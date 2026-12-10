package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/pablontiv/backscroll/internal/config"
	"github.com/pablontiv/backscroll/internal/input_config"
	"github.com/pablontiv/backscroll/internal/projects"
	"github.com/pablontiv/backscroll/internal/readers"
	"github.com/pablontiv/backscroll/internal/storage"
	"github.com/pablontiv/backscroll/internal/tagging"
	"github.com/pablontiv/backscroll/internal/templates"
)

// diagnosticsEnabled checks if startup diagnostics are enabled via env var
func diagnosticsEnabled() bool {
	return os.Getenv("BACKSCROLL_STARTUP_DIAGNOSTICS") == "1"
}

type startupSyncService struct {
	diagnostics        bool
	now                func() time.Time
	open               func(context.Context, string) (*storage.Database, error)
	activeInputs       func([]string) ([]input_config.InputDefinition, input_config.InputMode, error)
	loadGlobalRegistry func() (projects.ProjectRegistry, error)
	newRegistry        func() *readers.Registry
	syncFiles          func(context.Context, *storage.Database, []storage.IndexedFile) error
	getFileMetadata    func(string) (*int64, *string, error)
}

func newStartupSyncService() *startupSyncService {
	return &startupSyncService{
		diagnostics: diagnosticsEnabled(),
		now:         time.Now,
		open: func(ctx context.Context, path string) (*storage.Database, error) {
			db, diag, err := storage.OpenCompatible(ctx, path)
			if diag != nil {
				if db != nil {
					_ = db.Close()
				}
				return nil, fmt.Errorf("%s: %s", diag.Code, diag.Summary)
			}
			return db, err
		},
		activeInputs:       input_config.ActiveInputs,
		loadGlobalRegistry: projects.LoadGlobalRegistry,
		newRegistry:        newDefaultAutoSyncRegistry,
		syncFiles: func(ctx context.Context, db *storage.Database, files []storage.IndexedFile) error {
			return db.SyncFilesContext(ctx, files)
		},
		getFileMetadata: getFileMetadata,
	}
}

// startupPhaseTiming holds measurements for startup phases that occur before sync.
// Each root execution owns its value; direct legacy syncs leave measured false.
type startupPhaseTiming struct {
	LockAcquisitionTime time.Duration
	IndexPrepareTime    time.Duration
	measured            bool
	report              *startupDiagnostics
}

func newDefaultAutoSyncRegistry() *readers.Registry {
	reg := readers.NewRegistry()
	reg.Register(&readers.OpenCodeReader{})
	reg.Register(&readers.ClaudeReader{})
	reg.Register(&readers.PiReader{})
	reg.Register(&readers.OMPReader{})
	reg.Register(&readers.CodexReader{})
	reg.Register(&readers.AntigravityReader{})
	reg.Register(&readers.MarkdownDocumentReader{})
	reg.Register(&readers.MarkdownSectionsReader{})
	return reg
}

func usesFileMetadataPrefilter(reader readers.SessionReader) bool {
	// SQLite WAL commits may not change OpenCode's main database file.
	return reader.Name() != "opencode"
}

// getFileMetadata returns the size and mtime of a file in RFC3339 format.
// Returns (size, mtime, error). On error, all values are nil/empty.
// This is used by the v14 metadata prefilter to skip hashing unchanged files.
func getFileMetadata(path string) (*int64, *string, error) {
	stat, err := os.Stat(path)
	if err != nil {
		return nil, nil, fmt.Errorf("stat: %w", err)
	}

	size := stat.Size()
	mtime := stat.ModTime().Format(time.RFC3339)

	return &size, &mtime, nil
}

// The replay scheduler uses one discovered claim and one classification per
// unique source path, independent of input and discovery ordering.
type discoveredPathClaim struct {
	path        string
	def         input_config.InputDefinition
	reader      readers.SessionReader
	fingerprint string
}

type syncInputSemantics struct {
	source         string
	format         string
	decoderEpoch   uint64
	indexReasoning bool
}

func semanticsForClaim(claim discoveredPathClaim) syncInputSemantics {
	return syncInputSemantics{
		source:         claim.def.Source,
		format:         claim.reader.Name(),
		decoderEpoch:   claim.reader.IngestionEpoch(),
		indexReasoning: claim.def.Decode.IndexReasoning,
	}
}

func claimDescription(claim discoveredPathClaim) string {
	semantics := semanticsForClaim(claim)
	return fmt.Sprintf("%q (source=%q, format=%q, decoder_epoch=%d, index_reasoning=%t)",
		claim.def.ID, semantics.source, semantics.format, semantics.decoderEpoch, semantics.indexReasoning)
}

// contextMergeSort applies a stable deterministic ordering while checking ctx
// throughout copying and merging. Unlike the standard sort helpers, a canceled
// caller can interrupt a large in-memory sort rather than waiting for it to end.
func contextMergeSort[T any](ctx context.Context, values []T, less func(T, T) bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(values) < 2 {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	scratch := make([]T, len(values))
	if err := ctx.Err(); err != nil {
		return err
	}

	source, target := values, scratch
	for width := 1; width < len(values); width *= 2 {
		if err := ctx.Err(); err != nil {
			return err
		}
		for left := 0; left < len(values); left += 2 * width {
			if err := ctx.Err(); err != nil {
				return err
			}
			middle := min(left+width, len(values))
			right := min(left+2*width, len(values))
			i, j := left, middle
			for out := left; out < right; out++ {
				if err := ctx.Err(); err != nil {
					return err
				}
				switch {
				case i >= middle:
					target[out] = source[j]
					j++
				case j >= right:
					target[out] = source[i]
					i++
				case less(source[j], source[i]):
					target[out] = source[j]
					j++
				default:
					target[out] = source[i]
					i++
				}
			}
		}
		source, target = target, source
		if width > len(values)/2 {
			break
		}
	}
	if &source[0] != &values[0] {
		for i := range values {
			if err := ctx.Err(); err != nil {
				return err
			}
			values[i] = source[i]
		}
	}
	return ctx.Err()
}

// deduplicatePathClaims establishes one canonical parser contract per path.
// Discovery settings and input IDs do not affect parsing, so equivalent inputs
// may overlap. Source, effective reader format, and parser options must agree.
func deduplicatePathClaims(ctx context.Context, claims []discoveredPathClaim) ([]discoveredPathClaim, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	byPath := make(map[string][]discoveredPathClaim)
	for _, claim := range claims {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		byPath[claim.path] = append(byPath[claim.path], claim)
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	paths := make([]string, 0, len(byPath))
	for path := range byPath {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		paths = append(paths, path)
	}
	if err := contextMergeSort(ctx, paths, func(left, right string) bool { return left < right }); err != nil {
		return nil, err
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	unique := make([]discoveredPathClaim, 0, len(paths))
	for _, path := range paths {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		pathClaims := byPath[path]
		if err := contextMergeSort(ctx, pathClaims, func(left, right discoveredPathClaim) bool {
			return claimDescription(left) < claimDescription(right)
		}); err != nil {
			return nil, err
		}
		want := semanticsForClaim(pathClaims[0])
		for _, claim := range pathClaims[1:] {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if semanticsForClaim(claim) != want {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				descriptions := make([]string, 0, len(pathClaims))
				for _, conflicting := range pathClaims {
					if err := ctx.Err(); err != nil {
						return nil, err
					}
					descriptions = append(descriptions, claimDescription(conflicting))
				}
				return nil, fmt.Errorf("path %q is claimed by incompatible inputs: %s", path, strings.Join(descriptions, ", "))
			}
		}
		unique = append(unique, pathClaims[0])
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return unique, nil
}

type replayReason uint8

const (
	replaySemantics replayReason = 1 << iota
	replayOrigin
	replayEcho
	replayStale
)

type replayQueues struct {
	semantics []string
	origin    []string
	echo      []string
	stale     []string
}

type syncPathState struct {
	claim              discoveredPathClaim
	existingMeta       storage.FileMetadata
	exists             bool
	hash               string
	currentFingerprint string
	naturalParse       bool
}

// selectReplayPaths combines all parser-backed maintenance queues. Queue order
// is durable (ingestion semantics, origin, echo, stale), while duplicate paths
// retain all reasons and consume at most one slot. Only discovered,
// hash-immutable paths spend the replay budget; natural parses perform the same
// maintenance for free.
func selectReplayPaths(ctx context.Context, states map[string]*syncPathState, queues replayQueues, limit int) (map[string]replayReason, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	reasons := make(map[string]replayReason)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	ordered := make([]string, 0)
	addQueue := func(paths []string, reason replayReason) error {
		for _, path := range paths {
			if err := ctx.Err(); err != nil {
				return err
			}
			if reasons[path] == 0 {
				ordered = append(ordered, path)
			}
			reasons[path] |= reason
		}
		return nil
	}
	if err := addQueue(queues.semantics, replaySemantics); err != nil {
		return nil, err
	}
	if err := addQueue(queues.origin, replayOrigin); err != nil {
		return nil, err
	}
	if err := addQueue(queues.echo, replayEcho); err != nil {
		return nil, err
	}
	if err := addQueue(queues.stale, replayStale); err != nil {
		return nil, err
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	selected := make(map[string]replayReason)
	for _, path := range ordered {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(selected) >= limit {
			break
		}
		state := states[path]
		if state == nil || !state.exists || state.naturalParse ||
			state.existingMeta.Hash != state.hash {
			continue
		}
		selected[path] = reasons[path]
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return selected, nil
}

// isRacyCleanFile reports whether a file's mtime suggests it could be racy clean.
// A file is racy clean if its mtime is not strictly older than the recorded
// last_indexed time (within a 2-second granularity margin). Such files could have
// been edited in the same timestamp tick as the indexing, leaving size and mtime
// unchanged but content different. See git's racy-git documentation.
func isRacyCleanFile(fileMtime string, lastIndexed string) bool {
	// Parse fileMtime as RFC3339 (written by Go in sync_helpers.go:47)
	fileMt, err := time.Parse(time.RFC3339, fileMtime)
	if err != nil {
		return true // On parse error, assume racy (conservative)
	}

	// Parse lastIndexed. The indexed_files.last_indexed column is DATETIME type,
	// declared as "DEFAULT CURRENT_TIMESTAMP". SQLite stores it as "2006-01-02 15:04:05"
	// in raw text, but the modernc.org/sqlite driver converts DATETIME columns on read,
	// so Go receives RFC3339 format "2026-05-15T15:59:25Z". Inspecting with the sqlite3
	// CLI shows raw format and misleadingly suggests a SQLite-layout parse is required.
	// Verify through the driver (Go), not the CLI. Accept both formats for robustness.
	var indexTime time.Time

	const sqliteTimestampLayout = "2006-01-02 15:04:05"
	if indexTime, err = time.ParseInLocation(sqliteTimestampLayout, lastIndexed, time.UTC); err != nil {
		// Fall back to RFC3339 (actual driver behavior)
		if indexTime, err = time.Parse(time.RFC3339, lastIndexed); err != nil {
			return true // On parse error, assume racy (conservative)
		}
	}

	// File is racy if its mtime is not strictly older than last_indexed.
	// Allow 2 seconds margin to account for filesystem granularity (1-2 second typical).
	// Both times are now proper time.Time values; .After() compares instants correctly
	// across any timezone differences.
	const racyMarginSeconds = 2
	return fileMt.After(indexTime.Add(-time.Duration(racyMarginSeconds) * time.Second))
}

type startupWarningWriterKey struct{}

// maybeAutoSync preserves the legacy non-cancellable entry point by creating
// production dependencies for this invocation rather than using shared state.
func maybeAutoSync(cfg *config.Config, progress io.Writer) error {
	return newStartupSyncService().sync(context.Background(), cfg, progress, startupPhaseTiming{})
}

// sync performs an incremental sync operation with cancellation propagated
// through reader and storage work. Progress is transactional at this boundary:
// callers receive it only after every sync and maintenance phase succeeds.
func (s *startupSyncService) sync(ctx context.Context, cfg *config.Config, progress io.Writer, timing startupPhaseTiming) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	// Standalone sync callers resolve before opening the database too. Startup
	// and post-recovery sync reuse the already validated invocation snapshot.
	if inputSnapshotFrom(ctx) == nil {
		snapshot, err := s.resolveInputSnapshot(cfg)
		if err != nil {
			return fmt.Errorf("resolve inputs: %w", err)
		}
		ctx = context.WithValue(ctx, inputSnapshotKey{}, snapshot)
	}
	var bufferedProgress bytes.Buffer
	if err := s.syncWithProgress(ctx, cfg, &bufferedProgress, timing); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	_, _ = bufferedProgress.WriteTo(progress)
	return nil
}

type syncProgressKey struct{}
type syncProgressFunc func(phase string, files int) error

func withSyncProgress(ctx context.Context, observe syncProgressFunc) context.Context {
	return context.WithValue(ctx, syncProgressKey{}, observe)
}

func (s *startupSyncService) syncWithProgress(ctx context.Context, cfg *config.Config, progress io.Writer, timing startupPhaseTiming) (retErr error) {
	observe, _ := ctx.Value(syncProgressKey{}).(syncProgressFunc)
	diag := s.diagnostics
	report := timing.report
	standalone := report == nil
	if diag && standalone {
		report = s.newDiagnostics()
		report.lock = timing.LockAcquisitionTime
		report.prepare = timing.IndexPrepareTime
		report.hasLock, report.hasPrepare = timing.measured, timing.measured
	}

	var bytesHashed int64
	var filesHashed, filesSkipped int
	if diag {
		defer func() {
			if retErr != nil && report.active != nil {
				report.failedPhase = report.activeName
			}
			report.finishPhase()
			report.bytesHashed, report.filesHashed, report.filesSkipped = bytesHashed, filesHashed, filesSkipped
			if standalone {
				report.render(progress)
			}
		}()
	}
	registry, err := s.loadGlobalRegistry()
	if err != nil {
		return err
	}

	// Open database for reading to check if it exists
	// (this will auto-create if missing)
	db, err := s.open(ctx, cfg.DatabasePath)
	if err != nil {
		return fmt.Errorf("open database: %w", err)
	}
	defer func() { retErr = closeIndexDB(db, retErr) }()
	if err := ctx.Err(); err != nil {
		return err
	}

	// Metadata reads and durable replay discovery are database work too. Keep
	// them in the existing phase so the elapsed interval remains non-overlapping.
	if diag {
		report.beginPhase("Database", &report.database, &report.hasDatabase)
	}

	// Get existing file metadata for prefiltering
	existingMetadata, err := db.GetFileMetadataContext(ctx)
	if err != nil {
		return fmt.Errorf("get file metadata: %w", err)
	}

	// Load every durable parser-backed maintenance queue. Selection happens only
	// after natural new/modified work has been classified.
	stalePaths, err := db.StalePathsContext(ctx, storage.CurrentExtractionVersion)
	if err != nil {
		return fmt.Errorf("discover stale paths: %w", err)
	}
	echoPaths, err := db.PendingSearchEchoPathsContext(ctx)
	if err != nil {
		return fmt.Errorf("discover pending search echo paths: %w", err)
	}
	originPaths, err := db.PendingOriginPathsContext(ctx, storage.CurrentOriginVersion, len(existingMetadata))
	if err != nil {
		return fmt.Errorf("discover pending message origins: %w", err)
	}
	projectPaths, err := db.PendingProjectEvidencePathsContext(ctx)
	if err != nil {
		return fmt.Errorf("discover project proof paths: %w", err)
	}
	originPaths = append(originPaths, projectPaths...)
	if diag {
		report.finishPhase()
	}
	const replayParsesCap = 200

	// Build reader registry
	reg := s.newRegistry()

	// Use exactly the definitions validated before startup side effects.
	defs := cloneInputDefinitions(inputSnapshotFrom(ctx).definitions)
	if err := ctx.Err(); err != nil {
		return err
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	if diag {
		report.hasDiscovery = true
	}
	// Discover first, then establish a single parser contract for every path.
	// This makes hashing, parsing, and replay selection global rather than input-local.
	var claims []discoveredPathClaim
	if observe != nil {
		if err := observe("discovery", 0); err != nil {
			return err
		}
	}
	for _, def := range defs {
		if err := ctx.Err(); err != nil {
			return err
		}
		if def.Source == "" {
			def.Source = "session"
		}
		reader, err := reg.ForDef(def)
		if err != nil {
			return fmt.Errorf("resolve reader for input %q: %w", def.ID, err)
		}

		if diag {
			report.beginPhase("Discovery", &report.discovery, &report.hasDiscovery)
		}
		refs, err := reader.Discover(ctx, def)
		if err != nil {
			return fmt.Errorf("discover input %q: %w", def.ID, err)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if diag {
			report.finishPhase()
		}
		fingerprint := readers.IngestionFingerprint(reader, def)
		for _, ref := range refs {
			if err := ctx.Err(); err != nil {
				return err
			}
			claims = append(claims, discoveredPathClaim{path: ref, def: def, reader: reader, fingerprint: fingerprint})
		}
		if observe != nil {
			if err := observe("discovery", len(claims)); err != nil {
				return err
			}
		}
	}
	uniqueClaims, err := deduplicatePathClaims(ctx, claims)
	if err != nil {
		return err
	}

	if diag && len(uniqueClaims) == 0 {
		report.hasMetadata, report.hasHashing = true, true
	}
	// Classify every unique path before choosing replay work. New and modified
	// files are natural parses and therefore never spend the maintenance cap.
	states := make(map[string]*syncPathState, len(uniqueClaims))
	semanticsPaths := make([]string, 0, len(uniqueClaims))
	for _, claim := range uniqueClaims {
		if err := ctx.Err(); err != nil {
			return err
		}
		if observe != nil {
			if err := observe("hashing", len(states)); err != nil {
				return err
			}
		}
		ref, reader := claim.path, claim.reader
		existingMeta, exists := existingMetadata[ref]
		state := &syncPathState{
			claim:              claim,
			existingMeta:       existingMeta,
			exists:             exists,
			currentFingerprint: claim.fingerprint,
		}

		if diag {
			report.filesChecked++
			report.beginPhase("Metadata", &report.metadata, &report.hasMetadata)
		}
		if usesFileMetadataPrefilter(reader) && exists && existingMeta.Size != nil && existingMeta.Mtime != nil &&
			existingMeta.LastIndexed != nil {
			if fileSize, fileMtime, metadataErr := s.getFileMetadata(ref); metadataErr == nil &&
				fileSize != nil && fileMtime != nil && *fileSize == *existingMeta.Size && *fileMtime == *existingMeta.Mtime &&
				!isRacyCleanFile(*fileMtime, *existingMeta.LastIndexed) {
				state.hash = existingMeta.Hash
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if diag {
			report.finishPhase()
		}

		if diag {
			report.beginPhase("Hashing", &report.hashing, &report.hasHashing)
		}
		if state.hash == "" {
			state.hash, err = reader.Hash(ctx, ref)
			if err != nil {
				return fmt.Errorf("hash %s: %w", ref, err)
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if diag {
				filesHashed++
				if fileSize, _, metadataErr := s.getFileMetadata(ref); metadataErr == nil && fileSize != nil {
					bytesHashed += *fileSize
				}
			}
		} else if diag {
			filesSkipped++
		}
		if diag {
			report.finishPhase()
		}

		state.naturalParse = !exists || existingMeta.Hash != state.hash
		if exists && (existingMeta.IngestionFingerprint == nil || *existingMeta.IngestionFingerprint != state.currentFingerprint) {
			semanticsPaths = append(semanticsPaths, ref)
		}
		states[ref] = state
	}

	replaySet, err := selectReplayPaths(ctx, states, replayQueues{
		semantics: semanticsPaths,
		origin:    originPaths,
		echo:      echoPaths,
		stale:     stalePaths,
	}, replayParsesCap)
	if err != nil {
		return err
	}

	if diag {
		report.hasParsing = true
	}
	// Collect indexed files. uniqueClaims is path-sorted, so natural work and
	// selected replays are deterministic even when discovery order changes.
	var indexedFiles []storage.IndexedFile
	semanticsReplaysDone, staleReplaysDone := 0, 0
	skippedOpenCodeMessages := 0
	for _, claim := range uniqueClaims {
		if err := ctx.Err(); err != nil {
			return err
		}
		ref, def, reader := claim.path, claim.def, claim.reader
		state := states[ref]
		reason, replaySelected := replaySet[ref]
		if !state.naturalParse && !replaySelected {
			continue
		}
		if observe != nil {
			if err := observe("parsing", len(indexedFiles)); err != nil {
				return err
			}
		}
		if replaySelected {
			if reason&replaySemantics != 0 {
				semanticsReplaysDone++
				_, _ = fmt.Fprintf(progress, "Re-parsing changed ingestion semantics %d/%d: %s\n", semanticsReplaysDone, replayParsesCap, ref)
			} else {
				staleReplaysDone++
				_, _ = fmt.Fprintf(progress, "Re-parsing stale file %d/%d: %s\n", staleReplaysDone, replayParsesCap, ref)
			}
		}

		if diag {
			report.beginPhase("Parsing", &report.parsing, &report.hasParsing)
		}
		pf, err := reader.Parse(ctx, ref, def)
		if err != nil {
			return fmt.Errorf("parse %s: %w", ref, err)
		}
		if reader.Name() == "opencode" {
			skippedOpenCodeMessages += pf.SkippedMessages
		}
		if reader.Name() == "antigravity" && len(pf.Records) > 0 && pf.Records[0].SessionID == "" {
			// Do not mix fallback rows with a previously verified perennial
			// session. Leave file progress unchanged so the append can retry.
			verified, err := db.HasNativeSessionContext(ctx, ref)
			if err != nil {
				return fmt.Errorf("check session identity for %s: %w", ref, err)
			}
			if verified {
				if diag {
					report.finishPhase()
				}
				continue
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		// Use session cwd for project identification; fall back to file path if cwd is empty
		identPath := pf.Cwd
		if identPath == "" {
			identPath = ref
		}
		ident := projects.Identify(identPath, registry)
		evidence := "path_fallback"
		if ident.FromRegistry {
			evidence = "registry"
		}
		if pf.Cwd != "" {
			switch reader.Name() {
			case "claude", "pi", "codex", "omp", "opencode", "antigravity":
				evidence = "native_cwd"
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}

		var sessionTags tagging.Accumulator
		var indexedMsgs []storage.IndexedMessage
		nativeProjects := make(map[string]string)
		for ordinal, msg := range pf.Records {
			if err := ctx.Err(); err != nil {
				return err
			}
			msgProject, msgEvidence := ident.ProjectID, evidence
			if msg.SessionID != "" {
				msgProject, msgEvidence = "", "unknown"
			}
			if msg.Cwd != "" {
				var ok bool
				msgProject, ok = nativeProjects[msg.Cwd]
				if !ok {
					msgProject = projects.Identify(msg.Cwd, registry).ProjectID
					nativeProjects[msg.Cwd] = msgProject
				}
				msgEvidence = "native_cwd"
			}
			if msg.SessionID == "" {
				sessionTags.Add(msg.Content)
			}
			timestamp := ""
			if !msg.Timestamp.IsZero() {
				timestamp = msg.Timestamp.Format("2006-01-02T15:04:05Z07:00")
			}
			indexedMsgs = append(indexedMsgs, storage.IndexedMessage{
				SessionID: msg.SessionID, Project: msgProject, ProjectEvidence: msgEvidence,
				Ordinal:           ordinal,
				Role:              msg.Role,
				Origin:            msg.Origin,
				Text:              msg.Content,
				UUID:              msg.UUID,
				Timestamp:         timestamp,
				ContentType:       msg.ContentType,
				ToolName:          msg.ToolName,
				ToolUseID:         msg.ToolUseID,
				CommandHead:       msg.CommandHead,
				IsError:           msg.IsError,
				WasInterrupted:    msg.WasInterrupted,
				ExitCode:          msg.ExitCode,
				SearchEcho:        msg.SearchEcho,
				ExtractionVersion: storage.CurrentExtractionVersion,
			})
		}

		fileSize, fileMtime, _ := s.getFileMetadata(ref)
		if err := ctx.Err(); err != nil {
			return err
		}

		indexedFiles = append(indexedFiles, storage.IndexedFile{
			SourcePath:           ref,
			Source:               def.Source,
			Hash:                 pf.Hash,
			IngestionFingerprint: state.currentFingerprint,
			Project:              ident.ProjectID,
			ProjectEvidence:      evidence,
			Messages:             indexedMsgs,
			Tags:                 sessionTags.Tags(),
			FileSize:             fileSize,
			FileMtime:            fileMtime,
		})
		if diag {
			report.finishPhase()
		}
	}

	// Phase 5: Database
	if diag {
		report.beginPhase("Database", &report.database, &report.hasDatabase)
	}

	if observe != nil {
		if err := observe("commit", len(indexedFiles)); err != nil {
			return err
		}
	}
	// Sync all files
	if len(indexedFiles) > 0 {
		if err := s.syncFiles(ctx, db, indexedFiles); err != nil {
			return fmt.Errorf("sync files: %w", err)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
	}

	// Q3: Auto-upgrade stale templates from v1 to v2 after sync completes
	// Run in separate transaction for crash-safety
	miner := templates.NewMiner()
	const staleTemplateCap = 200
	const currentNormalizationVersion = 2
	staleTemplatePaths, err := db.StaleTemplatePathsContext(ctx, currentNormalizationVersion)
	if err != nil {
		return fmt.Errorf("discover stale templates: %w", err)
	} else if len(staleTemplatePaths) > 0 {
		// Cap at staleTemplateCap per run; FIFO processing across runs
		if len(staleTemplatePaths) > staleTemplateCap {
			staleTemplatePaths = staleTemplatePaths[:staleTemplateCap]
		}

		for _, sourcePath := range staleTemplatePaths {
			if err := ctx.Err(); err != nil {
				return err
			}
			msgs, err := db.LoadMessagesForPathContext(ctx, sourcePath)
			if err != nil {
				return fmt.Errorf("load messages for stale template path %s: %w", sourcePath, err)
			}

			deletedCount, err := db.BackfillTemplatesForFileContext(ctx, miner, sourcePath, msgs)
			if err != nil {
				return fmt.Errorf("re-mine templates for %s: %w", sourcePath, err)
			}
			if deletedCount > 0 {
				_, _ = fmt.Fprintf(progress, "Deleted %d stuck templates from %s\n", deletedCount, sourcePath)
			}
		}
	}

	// Re-derive correction signals recorded under a superseded detector epoch. This
	// is the only route for a session whose JSONL has expired while its indexed_files
	// row remains: SyncFiles skips it (not on disk) and BackfillDerived skips it (not
	// absent from indexed_files), so without this a detector fix never reaches it.
	// Bounded per run and convergent — see RederiveSupersededCorrections.
	if _, err := db.RederiveSupersededCorrectionsContext(ctx, staleTemplateCap); err != nil {
		return fmt.Errorf("re-derive superseded correction signals: %w", err)
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	if skippedOpenCodeMessages > 0 {
		warnings, ok := ctx.Value(startupWarningWriterKey{}).(io.Writer)
		if !ok {
			warnings = progress
		}
		_, _ = fmt.Fprintf(warnings, "warning: opencode: skipped %d messages without native session metadata\n", skippedOpenCodeMessages)
	}

	return nil
}
