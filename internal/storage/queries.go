package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/pablontiv/backscroll/internal/categories"
	"github.com/pablontiv/backscroll/internal/directsearch"
	"github.com/pablontiv/backscroll/internal/models"
	"github.com/pablontiv/backscroll/internal/projects"
	"github.com/pablontiv/backscroll/internal/sequences"
)

// Stats represents indexing statistics.
type Stats struct {
	TotalFiles      int
	TotalMessages   int
	IndexedAt       time.Time
	TotalChunks     int
	TotalEmbeddings int
	TotalVectors    int // chunks with embedding vector stored (V3)
}

// GetStats returns indexing statistics.
func (d *Database) GetStats() (Stats, error) {
	return d.GetStatsContext(context.Background())
}

// GetStatsContext is GetStats with cancellation propagated to every database query.
func (d *Database) GetStatsContext(ctx context.Context) (Stats, error) {
	var stats Stats
	if err := ctx.Err(); err != nil {
		return Stats{}, err
	}

	// Get total files
	err := d.db.QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM indexed_files
		WHERE hash <> ?
	`, recoveredSourceHash).Scan(&stats.TotalFiles)
	if err != nil {
		return Stats{}, fmt.Errorf("count files: %w", err)
	}

	// Get total messages
	err = d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM search_items WHERE source = 'session'").Scan(&stats.TotalMessages)
	if err != nil {
		return Stats{}, fmt.Errorf("count messages: %w", err)
	}

	// Get last indexed time (most recent timestamp)
	var lastIndexed sql.NullString
	err = d.db.QueryRowContext(ctx, `
		SELECT MAX(last_indexed)
		FROM indexed_files
		WHERE hash <> ?
	`, recoveredSourceHash).Scan(&lastIndexed)
	if err != nil && err != sql.ErrNoRows {
		return Stats{}, fmt.Errorf("get last indexed: %w", err)
	}

	if lastIndexed.Valid {
		// SQLite CURRENT_TIMESTAMP returns "YYYY-MM-DD HH:MM:SS"; also handle RFC3339.
		formats := []string{time.RFC3339, "2006-01-02 15:04:05"}
		for _, f := range formats {
			if t, err := time.Parse(f, lastIndexed.String); err == nil {
				stats.IndexedAt = t
				break
			}
		}
	}

	// Get chunk and embedding counts (V2 tables — present after migration).
	// Preserve compatibility by ignoring ordinary errors from these optional counts,
	// but never suppress cancellation.
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM chunks").Scan(&stats.TotalChunks); err != nil {
		if cancellation := optionalStatsQueryCancellation(ctx, err); cancellation != nil {
			return Stats{}, cancellation
		}
	}
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM embedding_metadata").Scan(&stats.TotalEmbeddings); err != nil {
		if cancellation := optionalStatsQueryCancellation(ctx, err); cancellation != nil {
			return Stats{}, cancellation
		}
	}
	// V3: chunks with embedding vector blob
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM chunks WHERE embedding IS NOT NULL").Scan(&stats.TotalVectors); err != nil {
		if cancellation := optionalStatsQueryCancellation(ctx, err); cancellation != nil {
			return Stats{}, cancellation
		}
	}
	if err := ctx.Err(); err != nil {
		return Stats{}, err
	}

	return stats, nil
}

func optionalStatsQueryCancellation(ctx context.Context, err error) error {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return nil
}

// TopicEntry represents a single topic with its document frequency.
type TopicEntry struct {
	Term  string
	Count int
}

// GetTopics returns the most frequently occurring terms across all indexed content.
// This uses a heuristic approach by analyzing the search_items text content
// and extracting common terms (3+ chars, not stopwords).
// For a full vocab-based approach, use FTS5's fts5vocab() function directly.
func (d *Database) GetTopics(project string, limit int) ([]TopicEntry, error) {
	if limit == 0 {
		limit = 50
	}

	query := "SELECT text FROM search_items WHERE source = 'session'"
	var args []interface{}
	if project != "" {
		query += " AND project = ?"
		args = append(args, project)
	}

	rows, err := d.db.Query(query, args...)
	if err != nil {
		return nil, fmt.Errorf("query text: %w", err)
	}
	defer func() { _ = rows.Close() }()

	freq := make(map[string]int)
	for rows.Next() {
		var text string
		if err := rows.Scan(&text); err != nil {
			continue
		}
		for _, word := range strings.Fields(strings.ToLower(text)) {
			word = strings.Trim(word, ".,!?;:\"'()[]{}*/\\-_")
			if len(word) >= 4 && !isCommonWord(word) {
				freq[word]++
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate text: %w", err)
	}

	// Sort by frequency
	type kv struct {
		k string
		v int
	}
	var sorted []kv
	for k, v := range freq {
		sorted = append(sorted, kv{k, v})
	}
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].v > sorted[j].v
	})

	var entries []TopicEntry
	for _, item := range sorted {
		if len(entries) >= limit {
			break
		}
		entries = append(entries, TopicEntry{Term: item.k, Count: item.v})
	}
	return entries, nil
}

// isCommonWord returns true for very common English words that aren't useful as topics.
func isCommonWord(w string) bool {
	common := map[string]bool{
		"this": true, "that": true, "with": true, "from": true,
		"have": true, "will": true, "been": true, "were": true,
		"they": true, "them": true, "their": true, "what": true,
		"when": true, "where": true, "which": true, "more": true,
		"also": true, "some": true, "than": true, "into": true,
		"your": true, "there": true, "here": true, "would": true,
		"could": true, "should": true, "about": true, "then": true,
	}
	return common[w]
}

// SessionEntry represents a session record.
type SessionEntry struct {
	SessionID string `json:",omitempty"`
	Path      string
	Project   string
	Timestamp time.Time
	Tags      []string
}

// ListOptions encapsulates flexible session-list query parameters (v2 grammar).
// Supports project filtering, ordering, pagination, and date bounds.
type ListOptions struct {
	Project     string // filter to project
	AllProjects bool   // if true, ignore Project filter
	Order       string // e.g., "timestamp:desc", "timestamp:asc" (default: timestamp:desc)
	Limit       int    // result limit (0 = no limit)
	Offset      int    // result offset
	After       *time.Time
	Before      *time.Time
}

// ListItemsV2 lists indexed sessions using v2 filter grammar.
// Supports --order (timestamp:asc|desc), --limit, --offset, --after, and --before.
func (d *Database) ListItemsV2(opts ListOptions) ([]SessionEntry, error) {
	return d.ListItemsV2Context(context.Background(), opts)
}

// ListItemsV2Context is ListItemsV2 with cancellation.
func (d *Database) ListItemsV2Context(ctx context.Context, opts ListOptions) ([]SessionEntry, error) {
	tx, err := d.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	query := `
		SELECT si.source_path, si.project, MAX(si.timestamp) as ts,COALESCE(si.session_id,'')
		FROM search_items si
		WHERE si.source = 'session'
	`

	var args []interface{}

	// Filter by project
	if opts.Project != "" && !opts.AllProjects {
		query += " AND si.project = ?"
		args = append(args, opts.Project)
	}

	// Date filters
	if opts.After != nil {
		query += " AND si.timestamp >= ?"
		args = append(args, opts.After.Format(time.RFC3339))
	}
	if opts.Before != nil {
		query += " AND si.timestamp < ?"
		args = append(args, opts.Before.Format(time.RFC3339))
	}

	query += `
		GROUP BY si.source_path, si.project, si.session_id
	`

	switch opts.Order {
	case "", "timestamp:desc":
		query += " ORDER BY ts DESC, si.source_path ASC, COALESCE(si.session_id,'') ASC, si.project ASC"
	case "timestamp:asc":
		query += " ORDER BY ts ASC, si.source_path ASC, COALESCE(si.session_id,'') ASC, si.project ASC"
	default:
		return nil, fmt.Errorf("invalid order %q: expected timestamp:desc or timestamp:asc", opts.Order)
	}
	query, args = appendPagination(query, args, opts.Limit, opts.Offset)

	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query items v2: %w", err)
	}

	var sessions []SessionEntry
	for rows.Next() {
		var entry SessionEntry
		var ts sql.NullString

		if err := rows.Scan(&entry.Path, &entry.Project, &ts, &entry.SessionID); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("scan item: %w", err)
		}

		if ts.Valid {
			t, _ := time.Parse(time.RFC3339, ts.String)
			entry.Timestamp = t
		}

		sessions = append(sessions, entry)
	}
	if err := errors.Join(rows.Close(), rows.Err()); err != nil {
		return nil, fmt.Errorf("iterate items: %w", err)
	}

	// Load tags for all sessions in one pass using GROUP_CONCAT.
	if len(sessions) == 0 {
		return sessions, nil
	}

	paths := make([]interface{}, len(sessions))
	for i, s := range sessions {
		paths[i] = s.Path
	}
	placeholder := strings.Repeat("?,", len(paths))
	placeholder = placeholder[:len(placeholder)-1]

	tagRows, err := tx.QueryContext(ctx,
		"SELECT source_path, COALESCE(session_id,''),tag FROM scoped_session_tags WHERE source_path IN ("+placeholder+") ORDER BY source_path, tag",
		paths...,
	)
	if err != nil {
		return nil, fmt.Errorf("query tags: %w", err)
	}
	defer func() { _ = tagRows.Close() }()

	tagsByPath := make(map[string][]string)
	for tagRows.Next() {
		var path, session, tag string
		if err := tagRows.Scan(&path, &session, &tag); err != nil {
			return nil, fmt.Errorf("scan tag: %w", err)
		}
		tagsByPath[path+"\x00"+session] = append(tagsByPath[path+"\x00"+session], tag)
	}
	if err := tagRows.Err(); err != nil {
		return nil, fmt.Errorf("iterate tags: %w", err)
	}

	for i := range sessions {
		sessions[i].Tags = tagsByPath[sessions[i].Path+"\x00"+sessions[i].SessionID]
	}

	return sessions, nil
}

// ListSessions lists indexed sessions, optionally filtered by project.
// If recent > 0, returns the N most recent sessions ordered by timestamp descending.
func (d *Database) ListSessions(project string, recent int) ([]SessionEntry, error) {
	query := `
		SELECT si.source_path, si.project, MAX(si.timestamp) as ts,COALESCE(si.session_id,'')
		FROM search_items si
		WHERE si.source = 'session'
	`

	var args []interface{}
	if project != "" {
		query += " AND si.project = ?"
		args = append(args, project)
	}

	query += `
		GROUP BY si.source_path, si.project, si.session_id
	`

	if recent > 0 {
		query += fmt.Sprintf(" ORDER BY ts DESC, si.source_path ASC, COALESCE(si.session_id,'') ASC, si.project ASC LIMIT %d", recent)
	}

	rows, err := d.db.Query(query, args...)
	if err != nil {
		return nil, fmt.Errorf("query sessions: %w", err)
	}

	// Collect sessions first, then close rows before issuing the tags query.
	// With SetMaxOpenConns(1), keeping rows open while issuing a second query
	// would deadlock on the single connection.
	var sessions []SessionEntry
	for rows.Next() {
		var entry SessionEntry
		var ts sql.NullString

		if err := rows.Scan(&entry.Path, &entry.Project, &ts, &entry.SessionID); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("scan session: %w", err)
		}

		if ts.Valid {
			t, _ := time.Parse(time.RFC3339, ts.String)
			entry.Timestamp = t
		}

		sessions = append(sessions, entry)
	}
	if err := rows.Close(); err != nil {
		return nil, fmt.Errorf("iterate sessions: %w", err)
	}

	// Load tags for all sessions in one pass using GROUP_CONCAT.
	if len(sessions) == 0 {
		return sessions, nil
	}

	paths := make([]interface{}, len(sessions))
	for i, s := range sessions {
		paths[i] = s.Path
	}
	placeholder := strings.Repeat("?,", len(paths))
	placeholder = placeholder[:len(placeholder)-1]

	tagRows, err := d.db.Query(
		"SELECT source_path, COALESCE(session_id,''),tag FROM scoped_session_tags WHERE source_path IN ("+placeholder+") ORDER BY source_path, tag",
		paths...,
	)
	if err != nil {
		return nil, fmt.Errorf("query tags: %w", err)
	}
	defer func() { _ = tagRows.Close() }()

	tagsByPath := make(map[string][]string)
	for tagRows.Next() {
		var path, session, tag string
		if err := tagRows.Scan(&path, &session, &tag); err != nil {
			return nil, fmt.Errorf("scan tag: %w", err)
		}
		tagsByPath[path+"\x00"+session] = append(tagsByPath[path+"\x00"+session], tag)
	}
	if err := tagRows.Err(); err != nil {
		return nil, fmt.Errorf("iterate tags: %w", err)
	}

	for i := range sessions {
		sessions[i].Tags = tagsByPath[sessions[i].Path+"\x00"+sessions[i].SessionID]
	}

	return sessions, nil
}

// Validate performs integrity checks on the database.
func (d *Database) Validate() error {
	return d.ValidateContext(context.Background())
}

// ValidateContext performs integrity checks with request cancellation.
func (d *Database) ValidateContext(ctx context.Context) error {
	// Check that all required tables exist
	tables := []string{
		"indexed_files",
		"search_items",
		"session_tags",
		"session_identity_tags",
		"dynamic_stopwords",
		"schema_migrations",
	}

	for _, table := range tables {
		var exists int
		err := d.db.QueryRowContext(ctx, `
			SELECT COUNT(*) FROM sqlite_master
			WHERE type='table' AND name=?
		`, table).Scan(&exists)
		if err != nil || exists == 0 {
			return fmt.Errorf("table %s does not exist", table)
		}
	}

	var orphanTags int
	if err := d.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM session_identity_tags tags WHERE NOT EXISTS(SELECT 1 FROM search_items si WHERE si.source_path=tags.source_path AND si.session_id=tags.session_id)`).Scan(&orphanTags); err != nil {
		return fmt.Errorf("check identity tags: %w", err)
	}
	if orphanTags != 0 {
		return fmt.Errorf("found %d orphaned session identity tags", orphanTags)
	}
	// Check FTS5 virtual table
	var ftsExists int
	err := d.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM sqlite_master
		WHERE type='table' AND name='messages_fts'
	`).Scan(&ftsExists)
	if err != nil || ftsExists == 0 {
		return fmt.Errorf("FTS5 virtual table messages_fts does not exist")
	}

	// Check FTS5 virtual table for tools
	var toolFTSExists int
	err = d.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM sqlite_master
		WHERE type='table' AND name='tool_fts'
	`).Scan(&toolFTSExists)
	if err != nil || toolFTSExists == 0 {
		return fmt.Errorf("FTS5 virtual table tool_fts does not exist")
	}

	// Check for orphaned search_items (not in indexed_files)
	var orphans int
	err = d.db.QueryRowContext(ctx, `
		SELECT COUNT(*) FROM search_items
		WHERE source_path NOT IN (SELECT path FROM indexed_files)
	`).Scan(&orphans)
	if err != nil {
		return fmt.Errorf("check for orphans: %w", err)
	}

	if orphans > 0 {
		return fmt.Errorf("found %d orphaned search_items", orphans)
	}

	return d.validateFTSMembership(ctx)
}

// OptimizeFTS optimizes the FTS5 index for better query performance.
// Note: VACUUM was intentionally removed; it requires an exclusive WAL lock
// and hangs indefinitely when other connections (or pool connections) exist.
func (d *Database) OptimizeFTS() error {
	_, err := d.db.Exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('optimize', 0)")
	if err != nil {
		return fmt.Errorf("optimize messages_fts: %w", err)
	}
	_, err = d.db.Exec("INSERT INTO tool_fts(tool_fts, rank) VALUES('optimize', 0)")
	if err != nil {
		return fmt.Errorf("optimize tool_fts: %w", err)
	}
	return nil
}

// RebuildFTS re-derives both FTS indexes without cancellation.
// It is retained for compatibility with existing callers.
func (d *Database) RebuildFTS() error {
	return d.RebuildFTSContext(context.Background())
}

// RebuildFTSContext re-derives both FTS indexes from search_items. FTS5's
// external-content rebuild command cannot preserve the content-type routing
// contract because it indexes every content row, so each index is cleared and
// repopulated with the same exact predicates used by the schema triggers.
//
// Both indexes are replaced in one transaction: cancellation or any error
// restores both prior indexes. search_items is never mutated; the database,
// not the filesystem, remains the perennial source of truth.
func (d *Database) RebuildFTSContext(ctx context.Context) (retErr error) {
	if err := ctx.Err(); err != nil {
		return err
	}

	// Keep transaction finalization under the gate rather than database/sql's
	// automatic context rollback so cancellation and commit have one owner.
	tx, err := d.db.BeginTx(context.WithoutCancel(ctx), nil)
	if err != nil {
		return fmt.Errorf("begin FTS rebuild transaction: %w", err)
	}
	gate := newSyncTransactionGate(ctx, tx)
	defer func() {
		if rollbackErr := gate.rollback(); rollbackErr != nil && !errors.Is(retErr, rollbackErr) {
			retErr = errors.Join(retErr, fmt.Errorf("rollback FTS rebuild transaction: %w", rollbackErr))
		}
		if cancelErr := gate.cancellationBeforeCommit(); cancelErr != nil && !errors.Is(retErr, cancelErr) {
			retErr = errors.Join(cancelErr, retErr)
		}
	}()

	statements := []struct {
		label string
		sql   string
	}{
		{"clear messages_fts", `INSERT INTO messages_fts(messages_fts) VALUES('delete-all')`},
		{"repopulate messages_fts", `
			INSERT INTO messages_fts(rowid, text)
			SELECT id, text FROM search_items
			WHERE content_type IN ('text', 'code', 'reasoning')
		`},
		{"clear tool_fts", `INSERT INTO tool_fts(tool_fts) VALUES('delete-all')`},
		{"repopulate tool_fts", `
			INSERT INTO tool_fts(rowid, text)
			SELECT id, text FROM search_items
			WHERE content_type = 'tool'
		`},
	}
	for _, statement := range statements {
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, statement.sql); err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			return fmt.Errorf("%s: %w", statement.label, err)
		}
	}
	if err := gate.commit(); err != nil {
		return fmt.Errorf("commit FTS rebuild: %w", err)
	}
	return nil
}

// TemplateQueryOpts controls template aggregation queries.
type TemplateQueryOpts struct {
	MinSupport int
	Project    string
	Tag        string // filter by session_tags.tag
	After      string // inclusive lower bound (date or RFC3339)
	Before     string // exclusive upper bound (date or RFC3339)
}

// TemplateRow is a result from AggregateTemplates.
type TemplateRow struct {
	TemplateID           int64    `json:"template_id"`
	Signature            string   `json:"signature"`
	TemplateText         string   `json:"template_text"`
	OccurrenceCount      int      `json:"occurrence_count"`
	ProjectsAffected     []string `json:"projects_affected"`
	SampleUUIDs          []string `json:"sample_uuids"`
	FirstSeen            string   `json:"first_seen"`
	LastSeen             string   `json:"last_seen"`
	NormalizationVersion int      `json:"normalization_version"`
}

// AggregateTemplates returns templates meeting min_support and optional filters.
func (d *Database) AggregateTemplates(opts TemplateQueryOpts) ([]TemplateRow, error) {
	return d.AggregateTemplatesContext(context.Background(), opts)
}

// AggregateTemplatesContext is AggregateTemplates with cancellation.
func (d *Database) AggregateTemplatesContext(ctx context.Context, opts TemplateQueryOpts) ([]TemplateRow, error) {
	minSupport := opts.MinSupport
	if minSupport < 1 {
		minSupport = 3
	}

	// Derive count at query time from template_matches (occurrence_count column is legacy/unused)
	query := `
		SELECT
			mt.id,
			mt.signature,
			mt.template_text,
			mt.first_seen,
			mt.last_seen,
			mt.normalization_version,
			COUNT(tm.id) as cnt,
			GROUP_CONCAT(DISTINCT si.project) as projects,
			GROUP_CONCAT(DISTINCT tm.item_uuid) as uuids
		FROM message_templates mt
		LEFT JOIN template_matches tm ON tm.template_id = mt.id
		LEFT JOIN search_items si ON si.id = ` + patternItemID("tm.item_uuid", "tm.source_path", "tm.ordinal") + `
		WHERE 1=1
	`
	filter, args := patternEligibility(opts.Project, opts.Tag, opts.After, opts.Before)
	query += filter

	query += ` GROUP BY mt.id HAVING cnt >= ? ORDER BY cnt DESC, mt.signature ASC`
	args = append(args, minSupport)

	rows, err := d.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query templates: %w", err)
	}
	defer rows.Close()

	var results []TemplateRow
	for rows.Next() {
		var r TemplateRow
		var projectsStr, uuidsStr sql.NullString
		if err := rows.Scan(&r.TemplateID, &r.Signature, &r.TemplateText,
			&r.FirstSeen, &r.LastSeen, &r.NormalizationVersion, &r.OccurrenceCount, &projectsStr, &uuidsStr); err != nil {
			return nil, fmt.Errorf("scan row: %w", err)
		}

		if projectsStr.Valid && projectsStr.String != "" {
			r.ProjectsAffected = strings.Split(projectsStr.String, ",")
		}
		if uuidsStr.Valid && uuidsStr.String != "" {
			uuids := strings.Split(uuidsStr.String, ",")
			// Limit to 3 samples for display.
			if len(uuids) > 3 {
				uuids = uuids[:3]
			}
			r.SampleUUIDs = uuids
		}

		results = append(results, r)
	}
	return results, rows.Err()
}

// CorrectionAggOpts filters and paginates correction aggregation.
type CorrectionAggOpts struct {
	Tag           string // filter eligible sessions before aggregation and pagination
	Project       string
	Origin        models.MessageOrigin
	After         string // inclusive lower bound (date or RFC3339)
	Before        string // exclusive upper bound (date or RFC3339)
	MinConfidence float64
	Limit         int
	Offset        int
	PendingOnly   bool // NEW: only candidates WITHOUT a 'correction' annotation
}

// CorrectionCandidate represents an aggregated correction signal window.
type CorrectionCandidate struct {
	UUID          string
	SourcePath    string
	Ordinal       int
	Detectors     []string
	MaxConfidence float64
	TextSnippet   string
	Origin        models.MessageOrigin `json:",omitempty"`
}

// AggregateCorrections returns correction candidates grouped by ordinal,
// ordered by max confidence descending. Detectors are sorted by name within
// each ordinal for determinism.
func (d *Database) AggregateCorrections(opts CorrectionAggOpts) ([]CorrectionCandidate, error) {
	return d.AggregateCorrectionsContext(context.Background(), opts)
}

// AggregateCorrectionsContext is AggregateCorrections with cancellation.
func (d *Database) AggregateCorrectionsContext(ctx context.Context, opts CorrectionAggOpts) ([]CorrectionCandidate, error) {
	if opts.Origin != "" && !models.ValidMessageOrigin(opts.Origin) {
		return nil, fmt.Errorf("invalid correction origin %q", opts.Origin)
	}

	query := `
		SELECT
			si.source_path,
			si.ordinal,
			si.text,
			MAX(cs.confidence) as max_confidence,
			GROUP_CONCAT(DISTINCT cs.detector ORDER BY cs.detector) as detectors,
			COALESCE(si.uuid, ''),
			si.origin
		FROM correction_signals cs
		JOIN search_items si ON si.id = ` + patternItemID("cs.item_uuid", "cs.source_path", "cs.ordinal") + `
	`

	if opts.PendingOnly {
		query += `
		LEFT JOIN annotations a ON (
			si.source_path = a.source_path
			AND si.ordinal = a.ordinal
			AND a.kind = 'correction'
		)
		`
	}

	query += `WHERE si.source = 'session'`
	filter, args := patternEligibility(opts.Project, opts.Tag, opts.After, opts.Before)
	query += filter
	if opts.PendingOnly {
		query += ` AND a.id IS NULL`
	}

	if opts.Origin != "" {
		query += " AND si.origin = ?"
		args = append(args, opts.Origin)
	}

	query += ` GROUP BY si.source_path, si.ordinal, si.uuid, si.origin
		HAVING MAX(cs.confidence) >= ?
		ORDER BY max_confidence DESC, si.source_path ASC, si.ordinal ASC, COALESCE(si.uuid, '') ASC
	`
	args = append(args, opts.MinConfidence)

	query, args = appendPagination(query, args, opts.Limit, opts.Offset)

	rows, err := d.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query corrections: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var candidates []CorrectionCandidate
	for rows.Next() {
		var c CorrectionCandidate
		var detectorsStr, uuid string
		var origin models.MessageOrigin
		if err := rows.Scan(&c.SourcePath, &c.Ordinal, &c.TextSnippet, &c.MaxConfidence, &detectorsStr, &uuid, &origin); err != nil {
			return nil, fmt.Errorf("scan correction: %w", err)
		}
		c.UUID = uuid
		if opts.Origin != "" {
			c.Origin = origin
		}
		if detectorsStr != "" {
			c.Detectors = strings.Split(detectorsStr, ",")
		}
		candidates = append(candidates, c)
	}
	return candidates, rows.Err()
}

// UpsertAnnotation inserts or replaces an annotation for a message.
// Resolves the target message to canonical (source_path, ordinal) coordinates.
// If uuid is provided, resolves from uuid; otherwise uses source_path+ordinal.
// Each supplied coordinate must match the UUID, even when supplied alone.
// Shares context's typed absence/ambiguity errors; rejection never writes.
func (d *Database) UpsertAnnotation(itemUUID, sourcePath string, ordinal int, kind, label string) error {
	// Preserve the legacy -1 absence sentinel for existing callers.
	if ordinal == -1 {
		return d.UpsertAnnotationWithOrdinal(itemUUID, sourcePath, nil, kind, label)
	}
	return d.UpsertAnnotationWithOrdinal(itemUUID, sourcePath, &ordinal, kind, label)
}

// UpsertAnnotationWithOrdinal distinguishes an omitted ordinal (nil) from an
// explicitly supplied value. Explicit negative ordinals never reach a write.
func (d *Database) UpsertAnnotationWithOrdinal(itemUUID, sourcePath string, suppliedOrdinal *int, kind, label string) error {
	return d.UpsertAnnotationContext(context.Background(), itemUUID, sourcePath, suppliedOrdinal, kind, label)
}

// UpsertAnnotationContext resolves and writes an annotation with cancellation.
func (d *Database) UpsertAnnotationContext(ctx context.Context, itemUUID, sourcePath string, suppliedOrdinal *int, kind, label string) error {
	ordinal := -1
	if suppliedOrdinal != nil {
		ordinal = *suppliedOrdinal
		if ordinal < 0 {
			return fmt.Errorf("ordinal must be non-negative when supplied")
		}
	}
	q := ContextRecordQuery{}
	if itemUUID != "" {
		q.UUID = &itemUUID
	} else if sourcePath != "" && ordinal >= 0 {
		q.SourcePath = &sourcePath
		n := int64(ordinal)
		q.Ordinal = &n
	} else {
		return fmt.Errorf("must provide either --uuid or both --path and --ordinal")
	}
	// Resolve and write in one transaction, using the same exact boundary as context.
	tx, err := d.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	anchor, err := resolveContextRecordAnchor(ctx, tx, q)
	if err != nil {
		// Keep annotation diagnostics at its public resolution boundary while
		// preserving shared context error identity through wrapping.
		if itemUUID != "" {
			return fmt.Errorf("resolve uuid %q: %w", itemUUID, err)
		}
		return fmt.Errorf("resolve source_path %q ordinal %d: %w", sourcePath, ordinal, err)
	}
	if itemUUID != "" && ((sourcePath != "" && sourcePath != anchor.sourcePath) || (ordinal >= 0 && int64(ordinal) != anchor.ordinal)) {
		return fmt.Errorf("uuid and path/ordinal refer to different messages: uuid=%q resolved to (%q,%d), caller provided (%q,%d)", itemUUID, anchor.sourcePath, anchor.ordinal, sourcePath, ordinal)
	}
	_, err = tx.ExecContext(ctx, `
		INSERT OR REPLACE INTO annotations
		(item_uuid, source_path, ordinal, kind, label, source, created_at)
		VALUES (?, ?, ?, ?, ?, 'agent', ?)
	`, anchor.uuid.String, anchor.sourcePath, anchor.ordinal, kind, label, time.Now().Format(time.RFC3339))
	if err != nil {
		return err
	}
	return tx.Commit()
}

// LoadSequencesOpts specifies filters for loading tool sequences.
type LoadSequencesOpts struct {
	Tag     string // filter eligible sessions before mining
	Project string // if set, filter to this project
	After   string // inclusive lower bound (date or RFC3339)
	Before  string // exclusive upper bound (date or RFC3339)
	Limit   int    // ignored: paginate mined patterns, never the input corpus
	Offset  int    // ignored: paginate mined patterns, never the input corpus
}

// LoadToolSequences loads tool sequences for PrefixSpan mining.
// Returns per-session sequences derived from tool_events, with categories applied.
func (d *Database) LoadToolSequences(opts LoadSequencesOpts) ([]sequences.Sequence, error) {
	return d.LoadToolSequencesContext(context.Background(), opts)
}

// LoadToolSequencesContext is LoadToolSequences with cancellation.
func (d *Database) LoadToolSequencesContext(ctx context.Context, opts LoadSequencesOpts) ([]sequences.Sequence, error) {
	mapper, err := categories.Load()
	if err != nil {
		return nil, fmt.Errorf("load categories: %w", err)
	}

	cte, args := eligibleToolEvents(opts.Project, opts.Tag, opts.After, opts.Before)
	query := cte + `SELECT session_path, session_identity, tool_name, command_head
		FROM eligible_tool_events ORDER BY session_path, session_identity, session_ordinal ASC, id ASC`

	rows, err := d.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query tool_events: %w", err)
	}
	defer rows.Close()

	// Group by source_path, categorize each tool, collect into sequences
	type sequenceKey struct{ path, session string }
	seqsByPath := make(map[sequenceKey][]string)
	for rows.Next() {
		var sourcePath, session, toolName string
		var commandHead *string
		if err := rows.Scan(&sourcePath, &session, &toolName, &commandHead); err != nil {
			return nil, fmt.Errorf("scan: %w", err)
		}
		head := ""
		if commandHead != nil {
			head = *commandHead
		}
		cat := mapper.Categorize(toolName, head)
		key := sequenceKey{sourcePath, session}
		seqsByPath[key] = append(seqsByPath[key], cat)
	}

	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("rows error: %w", err)
	}

	// Convert to []Sequence. Limit/Offset intentionally do NOT apply here:
	// they paginate the MINED PATTERNS at the CLI layer, never the input
	// corpus — truncating sessions before mining silently corrupts support
	// counts (and map order made the truncation nondeterministic).
	var result []sequences.Sequence
	for key, items := range seqsByPath {
		id := key.session
		if id == "" {
			id = key.path
		}
		result = append(result, sequences.Sequence{SessionID: id, Items: items})
	}

	return result, nil
}

// PendingOriginPaths returns a bounded queue of source-backed paths whose
// historical rows have not been read at currentVersion by an origin-aware
// parser. It never derives origin from stored role or text.
func (d *Database) PendingOriginPaths(currentVersion, limit int) ([]string, error) {
	return d.PendingOriginPathsContext(context.Background(), currentVersion, limit)
}

// PendingOriginPathsContext is PendingOriginPaths with cancellation propagated
// through the query and row iteration.
func (d *Database) PendingOriginPathsContext(ctx context.Context, currentVersion, limit int) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if limit <= 0 {
		return nil, nil
	}

	paths, err := d.queryPathsContext(ctx, `
		SELECT DISTINCT search_items.source_path
		FROM search_items
		JOIN indexed_files ON search_items.source_path = indexed_files.path
		WHERE search_items.origin_version IS NULL
		   OR search_items.origin_version < ?
		ORDER BY indexed_files.last_indexed DESC, search_items.source_path ASC
		LIMIT ?
	`, currentVersion, limit)
	if err != nil {
		return nil, fmt.Errorf("query pending origin paths: %w", err)
	}
	return paths, nil
}

// StalePaths returns source paths from session rows whose extraction_version is NULL
// or older than currentVersion, or whose v15 pairing provenance is still unknown.
// Rows are ordered by last_indexed ASC (FIFO draining). Only surviving source
// files can supply pairing evidence; expired outputs are never guessed from text.
func (d *Database) StalePaths(currentVersion int) ([]string, error) {
	return d.StalePathsContext(context.Background(), currentVersion)
}

// StalePathsContext is StalePaths with cancellation propagated through all
// discovery queries and row iteration.
func (d *Database) StalePathsContext(ctx context.Context, currentVersion int) ([]string, error) {
	return d.stalePathsContext(ctx, currentVersion)
}

// PendingSearchEchoPaths distinguishes the v15 backlog from older extraction
// epochs so already-classified perennial rows cannot consume its replay budget.
// It also requeues surviving sources whose tool rows were stored as search_echo=0
// with a serialized direct search call (pre-#80 Codex/OpenCode writes), so
// identity pairing can mark the paired result. Output-only rows stay unmatched.
//
// Candidate discovery uses a broad SQL prefilter (searchEchoZeroPrefilterSQL:
// any echo-zero tool row containing the literal substring "backscroll") and
// the strict per-shape decision happens in Go via
// directsearch.IsSerializedDirectSearchCall. Enumerating
// the accepted separator byte-sequences in SQL is provably unbounded —
// strings.Fields accepts every unicode.IsSpace rune and the shell argv adds
// JSON escaping on top — so no SQL-side shape matching exists to drift out of
// sync.
func (d *Database) PendingSearchEchoPaths() ([]string, error) {
	return d.PendingSearchEchoPathsContext(context.Background())
}

// PendingSearchEchoPathsContext streams the indexed candidate population once.
// The SQL predicate is a broad superset; only the shared Go predicate decides
// whether an echo-zero serialized call requires parser-backed pairing.
func (d *Database) PendingSearchEchoPathsContext(ctx context.Context) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	rows, err := d.db.QueryContext(ctx, `
		SELECT candidates.source_path, candidates.text, candidates.pending
		FROM (
			SELECT source_path, '' AS text, 1 AS pending
			FROM search_items WHERE source = 'session' AND search_echo IS NULL
			UNION ALL
			SELECT source_path, text, 0 AS pending
			FROM search_items WHERE source = 'session' AND search_echo IS NOT NULL
			  AND `+searchEchoZeroPrefilterSQL("search_items")+`
		) candidates
		LEFT JOIN indexed_files ON candidates.source_path = indexed_files.path
		ORDER BY indexed_files.last_indexed ASC, candidates.source_path ASC`)
	if err != nil {
		return nil, fmt.Errorf("query pending search echoes: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var paths []string
	kept := make(map[string]bool)
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var path, text string
		var pending bool
		if err := rows.Scan(&path, &text, &pending); err != nil {
			return nil, fmt.Errorf("scan pending search echo: %w", err)
		}
		if !kept[path] && (pending || directsearch.IsSerializedDirectSearchCall(text)) {
			kept[path] = true
			paths = append(paths, path)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate pending search echoes: %w", err)
	}
	return paths, ctx.Err()
}

func (d *Database) stalePathsContext(ctx context.Context, currentVersion int) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	rows, err := d.db.QueryContext(ctx, `
		SELECT DISTINCT search_items.source_path
		FROM search_items
		LEFT JOIN indexed_files ON search_items.source_path = indexed_files.path
		WHERE search_items.source = 'session'
		  AND (search_items.extraction_version IS NULL OR search_items.extraction_version < ?
		       OR search_items.search_echo IS NULL)
		ORDER BY indexed_files.last_indexed ASC, search_items.source_path ASC
	`, currentVersion)
	if err != nil {
		return nil, fmt.Errorf("query stale paths: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var paths []string
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var path string
		if err := rows.Scan(&path); err != nil {
			return nil, fmt.Errorf("scan stale path: %w", err)
		}
		paths = append(paths, path)
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate stale paths: %w", err)
	}

	return paths, nil
}

// ReresolveProjects retains the context-taking API used by existing callers.
func (d *Database) ReresolveProjects(ctx context.Context, resolver func(sourcePath string) string) (int64, error) {
	return d.ReresolveProjectsContext(ctx, resolver)
}

// ReresolveProjectsContext resolves unknown project labels in deterministic
// source-path order. NULL evidence remains reserved for pending native replay,
// including unavailable sources; path repair cannot establish parser completion.
// Cancellation rolls back the complete resolution set.
func (d *Database) ReresolveProjectsContext(ctx context.Context, resolver func(sourcePath string) string) (resolvedPaths int64, retErr error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	rows, err := d.db.QueryContext(ctx, `
		SELECT DISTINCT source_path FROM search_items
		WHERE (project = 'unknown' OR project IS NULL) AND project_evidence IN ('unknown','path_fallback')
		ORDER BY source_path ASC
	`)
	if err != nil {
		return 0, fmt.Errorf("query unknown source_paths: %w", err)
	}
	var sourcePaths []string
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			_ = rows.Close()
			return 0, err
		}
		var path string
		if err := rows.Scan(&path); err != nil {
			_ = rows.Close()
			return 0, fmt.Errorf("scan source_path: %w", err)
		}
		sourcePaths = append(sourcePaths, path)
	}
	if err := ctx.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, fmt.Errorf("iterate source_paths: %w", err)
	}
	if err := rows.Close(); err != nil {
		return 0, fmt.Errorf("close source_paths query: %w", err)
	}
	if len(sourcePaths) == 0 {
		return 0, nil
	}

	tx, err := d.db.BeginTx(context.WithoutCancel(ctx), nil)
	if err != nil {
		return 0, fmt.Errorf("begin project resolution transaction: %w", err)
	}
	gate := newSyncTransactionGate(ctx, tx)
	defer func() {
		if rollbackErr := gate.rollback(); rollbackErr != nil && !errors.Is(retErr, rollbackErr) {
			retErr = errors.Join(retErr, fmt.Errorf("rollback project resolution transaction: %w", rollbackErr))
		}
		if cancelErr := gate.cancellationBeforeCommit(); cancelErr != nil && !errors.Is(retErr, cancelErr) {
			retErr = errors.Join(cancelErr, retErr)
		}
	}()

	for _, sourcePath := range sourcePaths {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		resolvedID := resolver(sourcePath)
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if resolvedID == "" || resolvedID == "unknown" {
			continue
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE search_items SET project = ? WHERE source_path = ? AND session_id IS NULL AND project_evidence IN ('unknown','path_fallback')
		`, resolvedID, sourcePath); err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return 0, ctxErr
			}
			return 0, fmt.Errorf("update source_path %s: %w", sourcePath, err)
		}
		resolvedPaths++
	}
	if err := gate.commit(); err != nil {
		return 0, fmt.Errorf("commit project resolution transaction: %w", err)
	}
	return resolvedPaths, nil
}

// ReresolveProjectsWithRegistry re-resolves project identities using the global
// registry, correcting historical fallback labels when a registry entry matches.
// It iterates DISTINCT (source_path, project) tuples; for each path, decodes cwd,
// calls Identify with the registry, and updates rows if the registry ID differs
// from the stored fallback. Returns count of source_paths updated.
// Only registry matches count — fallback-only paths are skipped (no churn).
func (d *Database) ReresolveProjectsWithRegistry(ctx context.Context, registry projects.ProjectRegistry) (int64, error) {
	return d.ReresolveProjectsWithRegistryContext(ctx, registry)
}

// ReresolveProjectsWithRegistryContext corrects fallback project labels using
// registry matches only after parser completion (non-NULL evidence). Both the
// candidate query and transactional update guard pending native replay per row.
// Cancellation rolls back all updates from this call.
func (d *Database) ReresolveProjectsWithRegistryContext(ctx context.Context, registry projects.ProjectRegistry) (updatedPaths int64, retErr error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if len(registry.Projects) == 0 {
		return 0, nil
	}
	rows, err := d.db.QueryContext(ctx, `
		SELECT DISTINCT si.source_path, si.project
		FROM search_items si
		WHERE si.session_id IS NULL AND si.project IS NOT NULL AND si.project_evidence IN ('unknown','path_fallback')
		ORDER BY si.source_path ASC, si.project ASC
	`)
	if err != nil {
		return 0, fmt.Errorf("query paths for registry re-resolution: %w", err)
	}
	type pathLabel struct {
		path    string
		project string
	}
	var pathLabels []pathLabel
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			_ = rows.Close()
			return 0, err
		}
		var path, project string
		if err := rows.Scan(&path, &project); err != nil {
			_ = rows.Close()
			return 0, fmt.Errorf("scan path/project: %w", err)
		}
		pathLabels = append(pathLabels, pathLabel{path: path, project: project})
	}
	if err := ctx.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, fmt.Errorf("iterate path/project: %w", err)
	}
	if err := rows.Close(); err != nil {
		return 0, fmt.Errorf("close path/project query: %w", err)
	}
	if len(pathLabels) == 0 {
		return 0, nil
	}

	tx, err := d.db.BeginTx(context.WithoutCancel(ctx), nil)
	if err != nil {
		return 0, fmt.Errorf("begin registry re-resolution transaction: %w", err)
	}
	gate := newSyncTransactionGate(ctx, tx)
	defer func() {
		if rollbackErr := gate.rollback(); rollbackErr != nil && !errors.Is(retErr, rollbackErr) {
			retErr = errors.Join(retErr, fmt.Errorf("rollback registry re-resolution transaction: %w", rollbackErr))
		}
		if cancelErr := gate.cancellationBeforeCommit(); cancelErr != nil && !errors.Is(retErr, cancelErr) {
			retErr = errors.Join(cancelErr, retErr)
		}
	}()

	for _, path := range pathLabels {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		cwd := projects.DecodeCwdCandidateFromSessionPath(path.path)
		if cwd == "" {
			continue
		}
		identity := projects.Identify(cwd, registry)
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if !identity.FromRegistry {
			continue
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE search_items SET project = ?, project_evidence = 'registry' WHERE source_path = ? AND session_id IS NULL AND project_evidence IN ('unknown','path_fallback')
		`, identity.ProjectID, path.path); err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return 0, ctxErr
			}
			return 0, fmt.Errorf("update source_path %s: %w", path.path, err)
		}
		if identity.ProjectID != path.project {
			updatedPaths++
		}
	}
	if err := gate.commit(); err != nil {
		return 0, fmt.Errorf("commit registry re-resolution transaction: %w", err)
	}
	return updatedPaths, nil
}

// PendingProjectEvidencePathsContext returns historical rows that can acquire
// native cwd proof by reparsing configured, surviving sources.
func (d *Database) PendingProjectEvidencePathsContext(ctx context.Context) ([]string, error) {
	rows, err := d.db.QueryContext(ctx, "SELECT DISTINCT source_path FROM search_items WHERE project_evidence IS NULL ORDER BY source_path")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var paths []string
	for rows.Next() {
		var path string
		if err := rows.Scan(&path); err != nil {
			return nil, err
		}
		paths = append(paths, path)
	}
	return paths, rows.Err()
}
