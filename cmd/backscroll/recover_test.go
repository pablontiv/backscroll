package main

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/pablontiv/backscroll/internal/compat"
	"github.com/pablontiv/backscroll/internal/config"
	"github.com/pablontiv/backscroll/internal/input_config"
	"github.com/pablontiv/backscroll/internal/recovery"
	"github.com/pablontiv/backscroll/internal/storage"
	"github.com/spf13/cobra"
)

type fileSnapshot struct {
	Bytes []byte
	Mode  os.FileMode
	MTime time.Time
}

type firstWriteMarker struct {
	bytes.Buffer
	events *[]string
	marked bool
}

func (w *firstWriteMarker) Write(p []byte) (int, error) {
	if !w.marked {
		*w.events = append(*w.events, "report")
		w.marked = true
	}
	return w.Buffer.Write(p)
}

func buildRecoverRootWithConfig(t *testing.T, stdout, stderr io.Writer, activePath string) *cobra.Command {
	t.Helper()
	emptyInputs := filepath.Join(t.TempDir(), "empty-inputs")
	if err := os.MkdirAll(emptyInputs, 0o755); err != nil {
		t.Fatalf("mkdir empty recovery inputs: %v", err)
	}
	cfg := &config.Config{DatabasePath: activePath, SessionDirs: []string{emptyInputs}}
	return buildRootCmdWithDependencies(stdout, stderr, func(context.Context, io.Writer, startupCommandClass) startupResult {
		return startupResult{Config: cfg}
	}, newStartupSyncService(), recovery.Execute)
}

func TestRecoverDryRunDiagnosticsReachCLIAndMCP(t *testing.T) {
	active, cleanup := testEnv(t)
	defer cleanup()
	t.Setenv("BACKSCROLL_STARTUP_DIAGNOSTICS", "")
	stranded := filepath.Join(t.TempDir(), "stranded.db")
	const sharedUUID = "33333333-3333-4333-8333-333333333333"
	createRecoverTestDB(t, active, []storage.IndexedMessage{
		{UUID: sharedUUID, Role: "user", Text: "active payload", ContentType: "text"},
	})
	createRecoverTestDB(t, stranded, []storage.IndexedMessage{
		{UUID: sharedUUID, Role: "user", Text: "different payload", ContentType: "text"},
		{UUID: "short-id", Ordinal: 1, Role: "user", Text: "uninterpretable row", ContentType: "text"},
	})
	var stdout, stderr bytes.Buffer
	if status := realMain(&stdout, &stderr, []string{"recover", "--from", stranded, "--dry-run"}); status != 1 || stdout.Len() != 0 {
		t.Fatalf("recover exit = %d, stdout = %q, stderr = %q; want failure without a report", status, stdout.String(), stderr.String())
	}

	var mcpOut bytes.Buffer
	root := buildRootCmd(&mcpOut, io.Discard)
	args := fmt.Sprintf(`{"from":%q,"dry_run":true}`, stranded)
	root.SetIn(strings.NewReader(mcpFrame("tools/call", "backscroll_recover", args) + "\n"))
	if err := executeRoot(t.Context(), root, []string{"serve", "--stdio"}); err != nil {
		t.Fatal(err)
	}
	result, ok := decodeMap(t, mcpOut.String())["result"].(map[string]any)
	if !ok || result["isError"] != true || result["structuredContent"] != nil {
		t.Fatalf("MCP dry-run = %s, want a tool error without a report", mcpOut.String())
	}
	content, ok := result["content"].([]any)
	if !ok || len(content) != 1 {
		t.Fatalf("MCP error content = %v, want one text block", result["content"])
	}
	block, ok := content[0].(map[string]any)
	if !ok || block["type"] != "text" || block["text"] != strings.TrimSpace(stderr.String()) {
		t.Fatalf("MCP error = %v, want CLI diagnostic text %q", block, stderr.String())
	}
	for _, want := range []string{
		"uninterpretable_row: recovery input 1 row 1 has uninterpretable identity",
		`invalid recovery UUID "short-id"`,
		"recovery_conflict: recovery input 0 row 0 conflicts for uuid " + sharedUUID + " with 2 payload hashes",
		"recovery_conflict: recovery input 1 row 0 conflicts for uuid " + sharedUUID + " with 2 payload hashes",
	} {
		if !strings.Contains(stderr.String(), want) {
			t.Errorf("dry-run error missing %q in %q", want, stderr.String())
		}
	}
}

func TestRecoverExecuteReceivesCommandContext(t *testing.T) {
	cfg := &config.Config{DatabasePath: filepath.Join(t.TempDir(), "active.db")}
	type contextKey string
	const markerKey contextKey = "recover-context-marker"
	baseCtx := context.WithValue(context.Background(), markerKey, "present")
	ctx, cancel := context.WithCancel(baseCtx)
	cancel()

	called := false
	execute := func(execCtx context.Context, opts recovery.Options) (recovery.Report, error) {
		called = true
		if got := execCtx.Value(markerKey); got != "present" {
			t.Fatalf("recovery context marker = %v, want present", got)
		}
		if !errors.Is(execCtx.Err(), context.Canceled) {
			t.Fatalf("recovery context err = %v, want context canceled", execCtx.Err())
		}
		if opts.ActivePath != cfg.DatabasePath || opts.FromPath != "stranded.db" || !opts.DryRun {
			t.Fatalf("recovery options = %+v, want active=%q from=stranded.db dryRun=true", opts, cfg.DatabasePath)
		}
		return recovery.Report{ActivePath: opts.ActivePath}, nil
	}

	var stdout, stderr bytes.Buffer
	root := buildRootCmdWithDependencies(&stdout, &stderr, func(context.Context, io.Writer, startupCommandClass) startupResult {
		return startupResult{Config: cfg}
	}, newStartupSyncService(), execute)
	root.SetContext(ctx)
	root.SetArgs([]string{"recover", "--from", "stranded.db", "--dry-run"})
	if err := root.Execute(); err != nil {
		t.Fatalf("recover returned error: %v", err)
	}
	if !called {
		t.Fatal("recover execute seam was not called")
	}
}

func TestRecoverPostInstallSyncBeforeReport(t *testing.T) {
	cfg := &config.Config{DatabasePath: filepath.Join(t.TempDir(), "active.db")}
	type recoverContextKey struct{}
	ctx := context.WithValue(context.Background(), recoverContextKey{}, "post-install")
	events := []string{}
	stdout := &firstWriteMarker{events: &events}
	var stderr bytes.Buffer

	execute := func(_ context.Context, opts recovery.Options) (recovery.Report, error) {
		events = append(events, "recover")
		if opts.ActivePath != cfg.DatabasePath || opts.FromPath != "stranded.db" || opts.DryRun {
			t.Fatalf("recovery options = %+v, want active=%q from=stranded.db dryRun=false", opts, cfg.DatabasePath)
		}
		return recovery.Report{ActivePath: opts.ActivePath}, nil
	}

	syncService := newStartupSyncService()
	syncService.activeInputs = func([]string) ([]input_config.InputDefinition, input_config.InputMode, error) {
		return nil, input_config.ModeLegacy, nil
	}
	open := syncService.open
	syncService.open = func(gotCtx context.Context, path string) (*storage.Database, error) {
		events = append(events, "sync")
		if gotCtx.Value(recoverContextKey{}) != "post-install" {
			t.Fatalf("post-install sync did not receive command context")
		}
		if path != cfg.DatabasePath {
			t.Fatalf("post-install sync path = %q, want %q", path, cfg.DatabasePath)
		}
		return open(gotCtx, path)
	}

	root := buildRootCmdWithDependencies(stdout, &stderr, func(context.Context, io.Writer, startupCommandClass) startupResult {
		return startupResult{Config: cfg}
	}, syncService, execute)
	root.SetContext(ctx)
	root.SetArgs([]string{"recover", "--from", "stranded.db"})
	if err := root.Execute(); err != nil {
		t.Fatalf("recover returned error: %v", err)
	}
	want := []string{"recover", "sync", "report"}
	if !reflect.DeepEqual(events, want) {
		t.Fatalf("events=%v, want %v", events, want)
	}
}

func TestRecoverDryRunSkipsPostInstallSync(t *testing.T) {
	cfg := &config.Config{DatabasePath: filepath.Join(t.TempDir(), "active.db")}
	execute := func(_ context.Context, opts recovery.Options) (recovery.Report, error) {
		if !opts.DryRun {
			t.Fatalf("DryRun = false, want true")
		}
		return recovery.Report{ActivePath: opts.ActivePath}, nil
	}

	syncCalled := false
	syncService := newStartupSyncService()
	syncService.open = func(context.Context, string) (*storage.Database, error) {
		syncCalled = true
		return nil, errors.New("post-install sync unexpectedly called")
	}

	var stdout, stderr bytes.Buffer
	root := buildRootCmdWithDependencies(&stdout, &stderr, func(context.Context, io.Writer, startupCommandClass) startupResult {
		return startupResult{Config: cfg}
	}, syncService, execute)
	root.SetArgs([]string{"recover", "--from", "stranded.db", "--dry-run"})
	if err := root.Execute(); err != nil {
		t.Fatalf("recover dry-run returned error: %v", err)
	}
	if syncCalled {
		t.Fatal("post-install sync ran during dry-run")
	}
}

func TestRecoverPostInstallSyncFailurePreservesSyncCause(t *testing.T) {
	syncErr := errors.New("injected post-sync failure")
	cfg := &config.Config{DatabasePath: filepath.Join(t.TempDir(), "active.db")}
	installedPath := cfg.DatabasePath + ".installed"
	backupPath := cfg.DatabasePath + ".backup-test"

	execute := func(context.Context, recovery.Options) (recovery.Report, error) {
		return recovery.Report{ActivePath: installedPath, BackupPath: backupPath}, nil
	}
	syncService := newStartupSyncService()
	syncService.open = func(context.Context, string) (*storage.Database, error) { return nil, syncErr }

	var stdout, stderr bytes.Buffer
	root := buildRootCmdWithDependencies(&stdout, &stderr, func(context.Context, io.Writer, startupCommandClass) startupResult {
		return startupResult{Config: cfg}
	}, syncService, execute)
	root.SetArgs([]string{"recover", "--from", "stranded.db"})
	err := root.Execute()
	if !errors.Is(err, syncErr) {
		t.Fatalf("error=%v does not preserve post-sync failure", err)
	}
	var failure *startupFailure
	if errors.As(err, &failure) {
		t.Fatalf("error=%v unexpectedly matches startupFailure target %#v", err, failure)
	}
	if stdout.Len() != 0 {
		t.Fatalf("report printed before failed post-sync: %q", stdout.String())
	}
	for _, want := range []string{
		"recovery replacement installed at: " + installedPath,
		"manual recovery backup path: " + backupPath,
	} {
		if !strings.Contains(stderr.String(), want) {
			t.Fatalf("stderr=%q, want failure diagnostic %q", stderr.String(), want)
		}
	}
}

func TestRecoverLoadsFallbackConfigForRealDryRun(t *testing.T) {
	dir := t.TempDir()
	activePath := filepath.Join(dir, "active.db")
	fromPath := filepath.Join(dir, "stranded.db")
	setIndexPolicyEnv(t, activePath, filepath.Join(t.TempDir(), "config"))
	t.Chdir(dir)
	createRecoverTestDB(t, activePath, []storage.IndexedMessage{{
		Ordinal:     0,
		Role:        "user",
		Text:        "active fallback row",
		UUID:        "11111111-1111-4111-8111-111111111111",
		ContentType: "text",
		Timestamp:   "2026-08-18T00:00:00Z",
	}})
	createRecoverTestDB(t, fromPath, []storage.IndexedMessage{{
		Ordinal:     1,
		Role:        "assistant",
		Text:        "stranded fallback row",
		UUID:        "22222222-2222-4222-8222-222222222222",
		ContentType: "text",
		Timestamp:   "2026-08-18T00:01:00Z",
	}})
	before := inventoryDirectory(t, dir)

	var stdout, stderr bytes.Buffer
	cmd := newRecoverCmd(&stdout, &stderr, newStartupSyncService(), recovery.Execute)
	cmd.SetArgs([]string{"--from", fromPath, "--dry-run"})
	if err := cmd.Execute(); err != nil {
		t.Fatalf("fallback recovery dry run: %v; stderr=%q", err, stderr.String())
	}
	for _, want := range []string{
		"recovery dry run",
		"active path: " + canonicalRecoverTestPath(t, activePath),
		"input 1 records: 1",
		"input 2 records: 1",
		"final count: 2",
	} {
		if !strings.Contains(stdout.String(), want) {
			t.Fatalf("fallback recovery stdout missing %q: %s", want, stdout.String())
		}
	}
	if after := inventoryDirectory(t, dir); !reflect.DeepEqual(after, before) {
		t.Fatalf("fallback dry run changed input inventory\nbefore: %s\nafter: %s", describeInventory(before), describeInventory(after))
	}
}

func TestRecoverDryRunMatchesUnionApplyPlanWithoutWrites(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatalf("create isolated HOME: %v", err)
	}
	activePath := filepath.Join(dir, "active.db")
	fromPath := filepath.Join(dir, "stranded.db")
	createRecoverTestDB(t, activePath, []storage.IndexedMessage{{
		Ordinal:     0,
		Role:        "user",
		Text:        "kept active row",
		UUID:        "11111111-1111-4111-8111-111111111111",
		Timestamp:   "2026-08-18T00:00:00Z",
		ContentType: "text",
	}})
	createRecoverTestDB(t, fromPath, []storage.IndexedMessage{
		{
			Ordinal:     0,
			Role:        "user",
			Text:        "kept active row",
			UUID:        "11111111-1111-4111-8111-111111111111",
			Timestamp:   "2026-08-18T00:00:00Z",
			ContentType: "text",
		},
		{
			Ordinal:     1,
			Role:        "assistant",
			Text:        "rescued stranded row",
			UUID:        "22222222-2222-4222-8222-222222222222",
			Timestamp:   "2026-08-18T00:01:00Z",
			ContentType: "text",
		},
	})

	expected := expectedRecoveryPlan(t, activePath, fromPath)
	if len(expected.InputShapes) != 2 {
		t.Fatalf("expected recovery input shapes = %d, want 2", len(expected.InputShapes))
	}
	before := inventoryDirectory(t, dir)

	t.Setenv("HOME", home)
	t.Setenv("BACKSCROLL_CONFIG_DIR", filepath.Join(dir, "config"))
	t.Setenv("BACKSCROLL_DATABASE_PATH", activePath)
	t.Chdir(dir)

	var stdout, stderr bytes.Buffer
	root := buildRecoverRootWithConfig(t, &stdout, &stderr, activePath)
	root.SetArgs([]string{"recover", "--from", fromPath, "--dry-run"})
	err := root.Execute()
	if err != nil {
		t.Fatalf("recover dry run returned error: %v\nstderr=%s", err, stderr.String())
	}
	if stderr.String() != "" {
		t.Fatalf("stderr = %q, want empty", stderr.String())
	}

	after := inventoryDirectory(t, dir)
	if !reflect.DeepEqual(after, before) {
		t.Fatalf("dry run mutated active directory inventory\nbefore: %s\nafter:  %s", describeInventory(before), describeInventory(after))
	}

	resolvedActivePath := canonicalRecoverTestPath(t, activePath)
	out := stdout.String()
	wantParts := []string{
		"recovery dry run",
		"active path: " + resolvedActivePath,
		"replacement target: " + resolvedActivePath,
		"backup path: " + filepath.Join(filepath.Dir(resolvedActivePath), "."+filepath.Base(resolvedActivePath)+".backup-<UTC>-<randomhex>"),
		"input 1 records: 1",
		"input 2 records: 2",
		"exact duplicates: 1",
		"final count: 2",
		fmt.Sprintf("input 1 shape: version=%d signature=%s", expected.InputShapes[0].AppliedVersion, expected.InputShapes[0].Signature),
		fmt.Sprintf("input 2 shape: version=%d signature=%s", expected.InputShapes[1].AppliedVersion, expected.InputShapes[1].Signature),
	}
	for _, want := range wantParts {
		if !strings.Contains(out, want) {
			t.Fatalf("stdout missing %q\nstdout:\n%s", want, out)
		}
	}
}

func TestRecoverCommandPreservesApplyFailureAs(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatalf("create isolated HOME: %v", err)
	}
	activePath := filepath.Join(dir, "active.db")
	fromPath := filepath.Join(dir, "stranded.db")
	sharedUUID := "99999999-9999-4999-8999-999999999999"
	createRecoverTestDB(t, activePath, []storage.IndexedMessage{{Ordinal: 0, Role: "user", Text: "cli active conflict", UUID: sharedUUID, ContentType: "text"}})
	createRecoverTestDB(t, fromPath, []storage.IndexedMessage{{Ordinal: 0, Role: "user", Text: "cli stranded conflict", UUID: sharedUUID, ContentType: "text"}})

	t.Setenv("HOME", home)
	t.Setenv("BACKSCROLL_CONFIG_DIR", filepath.Join(dir, "config"))
	t.Setenv("BACKSCROLL_DATABASE_PATH", activePath)
	t.Chdir(dir)

	var stdout, stderr bytes.Buffer
	root := buildRecoverRootWithConfig(t, &stdout, &stderr, activePath)
	root.SetArgs([]string{"recover", "--from", fromPath})
	err := root.Execute()
	if err == nil {
		t.Fatal("recover command succeeded; want planning conflict error")
	}
	var failure *recovery.ApplyFailure
	if !errors.As(err, &failure) {
		t.Fatalf("command error %T %[1]v, want errors.As to *recovery.ApplyFailure", err)
	}
	if failure.Phase != recovery.ApplyFailurePhase("planning") {
		t.Fatalf("ApplyFailure phase = %s, want planning", failure.Phase)
	}
}

func TestRecoverApplyReportsActualBackupAndCounts(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatalf("create isolated HOME: %v", err)
	}
	activePath := filepath.Join(dir, "active.db")
	fromPath := filepath.Join(dir, "stranded.db")
	createRecoverTestDB(t, activePath, []storage.IndexedMessage{{
		Ordinal:     0,
		Role:        "user",
		Text:        "cli active row",
		UUID:        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		Timestamp:   "2026-08-18T00:00:00Z",
		ContentType: "text",
	}})
	createRecoverTestDB(t, fromPath, []storage.IndexedMessage{{
		Ordinal:     0,
		Role:        "assistant",
		Text:        "cli stranded row",
		UUID:        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		Timestamp:   "2026-08-18T00:01:00Z",
		ContentType: "text",
	}})
	activeBefore, err := os.ReadFile(activePath)
	if err != nil {
		t.Fatalf("read active before recovery: %v", err)
	}

	t.Setenv("HOME", home)
	t.Setenv("BACKSCROLL_CONFIG_DIR", filepath.Join(dir, "config"))
	t.Setenv("BACKSCROLL_DATABASE_PATH", activePath)
	t.Chdir(dir)

	var stdout, stderr bytes.Buffer
	root := buildRecoverRootWithConfig(t, &stdout, &stderr, activePath)
	root.SetArgs([]string{"recover", "--from", fromPath})
	if err := root.Execute(); err != nil {
		t.Fatalf("recover apply returned error: %v\nstderr=%s", err, stderr.String())
	}
	if stderr.String() != "" {
		t.Fatalf("stderr = %q, want empty", stderr.String())
	}

	resolvedActivePath := canonicalRecoverTestPath(t, activePath)
	out := stdout.String()
	backupPath := recoverOutputValue(t, out, "backup path: ")
	wantParts := []string{
		"recovery complete",
		"active path: " + resolvedActivePath,
		"replacement target: " + resolvedActivePath,
		"backup path: " + backupPath,
		"input 1 records: 1",
		"input 2 records: 1",
		"exact duplicates: 0",
		"final count: 2",
	}
	for _, want := range wantParts {
		if !strings.Contains(out, want) {
			t.Fatalf("stdout missing %q\nstdout:\n%s", want, out)
		}
	}
	backupBytes, err := os.ReadFile(backupPath)
	if err != nil {
		t.Fatalf("read reported backup %s: %v", backupPath, err)
	}
	if !bytes.Equal(backupBytes, activeBefore) {
		t.Fatalf("reported backup bytes differ from original active bytes")
	}
}

func TestRecoverInstalledDestinationPassesIndexedValidation(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	activePath := filepath.Join(dir, "active.db")
	strandedPath := filepath.Join(dir, "stranded.db")
	createRecoverFixtureDB(t, activePath, "active-v13.sql", map[string]string{
		"uuid-active-v13": "11111111-1111-4111-8111-111111111111",
	})
	createRecoverFixtureDB(t, strandedPath, "stranded-v7.sql", map[string]string{
		"uuid-stranded-v7": "22222222-2222-4222-8222-222222222222",
	})
	activeBefore, err := os.ReadFile(activePath)
	if err != nil {
		t.Fatal(err)
	}

	t.Setenv("HOME", home)
	t.Setenv("BACKSCROLL_CONFIG_DIR", filepath.Join(dir, "config"))
	t.Setenv("BACKSCROLL_DATABASE_PATH", activePath)
	t.Chdir(dir)

	var recoverOut, recoverErr bytes.Buffer
	recoverCmd := buildRecoverRootWithConfig(t, &recoverOut, &recoverErr, activePath)
	recoverCmd.SetArgs([]string{"recover", "--from", strandedPath})
	if err := recoverCmd.Execute(); err != nil {
		t.Fatalf("recover: %v\nstderr=%s", err, recoverErr.String())
	}
	if recoverErr.String() != "" {
		t.Fatalf("recover stderr = %q, want empty", recoverErr.String())
	}
	backupPath := recoverOutputValue(t, recoverOut.String(), "backup path: ")
	backupBytes, err := os.ReadFile(backupPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(backupBytes, activeBefore) {
		t.Fatal("active backup differs from pre-recovery database")
	}

	var validateOut, validateErr bytes.Buffer
	validateCmd := buildRootCmd(&validateOut, &validateErr)
	validateCmd.SetArgs([]string{"validate"})
	if err := validateCmd.Execute(); err != nil {
		t.Fatalf("validate recovered destination: %v\nstdout=%s\nstderr=%s", err, validateOut.String(), validateErr.String())
	}
	if validateErr.String() != "" {
		t.Fatalf("validate stderr = %q, want empty", validateErr.String())
	}

	db, err := storage.OpenReadOnly(activePath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	var records, accountedPaths, ftsHits int
	if err := db.DB().QueryRow(`SELECT COUNT(*) FROM search_items`).Scan(&records); err != nil {
		t.Fatal(err)
	}
	if err := db.DB().QueryRow(`SELECT COUNT(*) FROM indexed_files`).Scan(&accountedPaths); err != nil {
		t.Fatal(err)
	}
	if err := db.DB().QueryRow(`SELECT COUNT(*) FROM messages_fts WHERE messages_fts MATCH 'default'`).Scan(&ftsHits); err != nil {
		t.Fatal(err)
	}
	if records != 4 || accountedPaths != 4 || ftsHits != 2 {
		t.Fatalf("recovered database counts records=%d paths=%d fts=%d, want 4/4/2", records, accountedPaths, ftsHits)
	}
}

func TestRecoverCommandReturnsStructuredApplyFailure(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatalf("create isolated HOME: %v", err)
	}
	missingActivePath := filepath.Join(dir, "missing-active.db")
	fromPath := filepath.Join(dir, "stranded.db")
	createRecoverTestDB(t, fromPath, []storage.IndexedMessage{{
		Ordinal:     0,
		Role:        "assistant",
		Text:        "cli stranded structured failure",
		UUID:        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		ContentType: "text",
	}})

	t.Setenv("HOME", home)
	t.Setenv("BACKSCROLL_CONFIG_DIR", filepath.Join(dir, "config"))
	t.Setenv("BACKSCROLL_DATABASE_PATH", missingActivePath)
	t.Chdir(dir)

	var stdout, stderr bytes.Buffer
	root := buildRecoverRootWithConfig(t, &stdout, &stderr, missingActivePath)
	root.SetArgs([]string{"recover", "--from", fromPath})
	err := root.Execute()
	if err == nil {
		t.Fatalf("recover apply succeeded; want structured failure")
	}
	var failure *recovery.ApplyFailure
	if !errors.As(err, &failure) {
		t.Fatalf("error %T %[1]v, want *recovery.ApplyFailure", err)
	}
	if failure.ActivePath == "" || failure.State == "" || failure.Phase == "" {
		t.Fatalf("incomplete structured failure: %+v", failure)
	}
}

func TestRecoverCommandRejectsEmptyFromBeforeApply(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatalf("create isolated HOME: %v", err)
	}
	activePath := filepath.Join(dir, "active.db")

	t.Setenv("HOME", home)
	t.Setenv("BACKSCROLL_CONFIG_DIR", filepath.Join(dir, "config"))
	t.Setenv("BACKSCROLL_DATABASE_PATH", activePath)
	t.Chdir(dir)

	var stdout, stderr bytes.Buffer
	root := buildRecoverRootWithConfig(t, &stdout, &stderr, activePath)
	root.SetArgs([]string{"recover", "--from", ""})
	err := root.Execute()
	if err == nil {
		t.Fatal("recover command succeeded; want empty --from validation failure")
	}
	if !strings.Contains(err.Error(), "--from path must not be empty") {
		t.Fatalf("command error = %v, want empty --from validation failure", err)
	}
	var failure *recovery.ApplyFailure
	if errors.As(err, &failure) {
		t.Fatalf("command reached recovery apply: %+v", failure)
	}
}

func TestRecoverCommandPathCanonicalizationFailurePreservesApplyFailureAs(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatalf("create isolated HOME: %v", err)
	}
	activePath := filepath.Join(dir, "active.db")
	fromPath := filepath.Join(dir, "broken-link.db")
	createRecoverTestDB(t, activePath, []storage.IndexedMessage{{Ordinal: 0, Role: "user", Text: "cli active", UUID: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", ContentType: "text"}})
	if err := os.Symlink(filepath.Join(dir, "missing-target.db"), fromPath); err != nil {
		t.Skipf("symlink unsupported: %v", err)
	}

	t.Setenv("HOME", home)
	t.Setenv("BACKSCROLL_CONFIG_DIR", filepath.Join(dir, "config"))
	t.Setenv("BACKSCROLL_DATABASE_PATH", activePath)
	t.Chdir(dir)

	var stdout, stderr bytes.Buffer
	root := buildRecoverRootWithConfig(t, &stdout, &stderr, activePath)
	root.SetArgs([]string{"recover", "--from", fromPath})
	execErr := root.Execute()
	if execErr == nil {
		t.Fatal("recover command succeeded; want structured symlink failure")
	}
	var failure *recovery.ApplyFailure
	if !errors.As(execErr, &failure) {
		t.Fatalf("command error %T %[1]v, want *recovery.ApplyFailure", execErr)
	}
	wantFromPath, err := filepath.Abs(fromPath)
	if err != nil {
		t.Fatalf("absolute from path: %v", err)
	}
	if failure.FromPath != wantFromPath || failure.ActivePath != canonicalRecoverTestPath(t, activePath) {
		t.Fatalf("ApplyFailure paths active=%q from=%q", failure.ActivePath, failure.FromPath)
	}
	if !strings.Contains(execErr.Error(), "resolve database symlink") {
		t.Fatalf("error = %v, want symlink details", execErr)
	}
}

func TestRecoverRejectsMissingFrom(t *testing.T) {
	var stdout, stderr bytes.Buffer
	cmd := buildRecoverRootWithConfig(t, &stdout, &stderr, filepath.Join(t.TempDir(), "active.db"))
	cmd.SetArgs([]string{"recover", "--dry-run"})
	err := cmd.Execute()
	if err == nil {
		t.Fatalf("recover without --from succeeded; stdout=%q stderr=%q", stdout.String(), stderr.String())
	}
	if stdout.String() != "" {
		t.Fatalf("stdout = %q, want empty", stdout.String())
	}
	if !strings.Contains(err.Error(), `required flag(s) "from" not set`) && !strings.Contains(stderr.String(), `required flag(s) "from" not set`) {
		t.Fatalf("missing --from error = %v, stderr=%q", err, stderr.String())
	}
}

func TestRecoverHelpDocumentsRequiredFromFlagWithoutConfig(t *testing.T) {
	stdout, stderr, err := runCmd("recover", "--help")
	if err != nil {
		t.Fatalf("recover --help failed: %v stderr=%q", err, stderr)
	}
	for _, want := range []string{"Recover stranded database rows", "--from string", "--dry-run"} {
		if !strings.Contains(stdout, want) {
			t.Fatalf("recover --help missing %q in:\n%s", want, stdout)
		}
	}
	if stderr != "" {
		t.Fatalf("recover --help wrote stderr: %q", stderr)
	}
}

func TestRecoverHasNoGeneralMergeFlags(t *testing.T) {
	tests := []struct {
		name string
		args []string
	}{
		{name: "into", args: []string{"recover", "--from", "one.db", "--into", "two.db", "--dry-run"}},
		{name: "force", args: []string{"recover", "--from", "one.db", "--force", "--dry-run"}},
		{name: "partial", args: []string{"recover", "--from", "one.db", "--partial", "--dry-run"}},
		{name: "merge", args: []string{"recover", "--from", "one.db", "--merge", "--dry-run"}},
		{name: "skip", args: []string{"recover", "--from", "one.db", "--skip", "--dry-run"}},
		{name: "repeated-from", args: []string{"recover", "--from", "one.db", "--from", "two.db", "--dry-run"}},
		{name: "positional-arg", args: []string{"recover", "--from", "one.db", "--dry-run", "extra.db"}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			cmd := buildRecoverRootWithConfig(t, &stdout, &stderr, filepath.Join(t.TempDir(), "active.db"))
			cmd.SetArgs(tt.args)
			err := cmd.Execute()
			if err == nil {
				t.Fatalf("%v succeeded; stdout=%q stderr=%q", tt.args, stdout.String(), stderr.String())
			}
			if stdout.String() != "" {
				t.Fatalf("stdout = %q, want empty", stdout.String())
			}
		})
	}
}

func createRecoverFixtureDB(t *testing.T, path, fixture string, replacements map[string]string) {
	t.Helper()
	fixturePath := filepath.Join("..", "..", "tests", "fixtures", "recovery", fixture)
	body, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read recovery fixture %s: %v", fixturePath, err)
	}
	sqlText := string(body)
	for from, to := range replacements {
		sqlText = strings.ReplaceAll(sqlText, from, to)
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open recovery fixture %s: %v", path, err)
	}
	if _, err := db.Exec(sqlText); err != nil {
		_ = db.Close()
		t.Fatalf("execute recovery fixture %s: %v", fixture, err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close recovery fixture %s: %v", path, err)
	}
}

func createRecoverTestDB(t *testing.T, path string, messages []storage.IndexedMessage) {
	t.Helper()
	db, err := storage.Open(path)
	if err != nil {
		t.Fatalf("open test database %s: %v", path, err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			t.Fatalf("close test database %s: %v", path, err)
		}
	}()

	if err := db.SyncFiles([]storage.IndexedFile{{
		SourcePath: "/sessions/shared.jsonl",
		Source:     "session",
		Hash:       "hash-" + filepath.Base(path),
		Project:    "project",
		Messages:   messages,
	}}); err != nil {
		t.Fatalf("sync test database %s: %v", path, err)
	}
}

func expectedRecoveryPlan(t *testing.T, paths ...string) compat.RecoveryPlan {
	t.Helper()
	inputs := make([]compat.RecoveryInput, 0, len(paths))
	for _, path := range paths {
		db, err := storage.OpenImmutableReadOnly(path)
		if err != nil {
			t.Fatalf("open immutable readonly %s: %v", path, err)
		}
		input, diag, err := storage.ReadRecoveryInput(context.Background(), db)
		closeErr := db.Close()
		if err != nil {
			t.Fatalf("read recovery input %s: %v", path, err)
		}
		if diag != nil {
			t.Fatalf("read recovery input %s diagnostic: %+v", path, diag)
		}
		if closeErr != nil {
			t.Fatalf("close readonly %s: %v", path, closeErr)
		}
		inputs = append(inputs, input)
	}
	plan, diagnostics, err := compat.PlanRecovery(inputs)
	if err != nil {
		t.Fatalf("PlanRecovery: %v", err)
	}
	if len(diagnostics) != 0 {
		t.Fatalf("PlanRecovery diagnostics: %+v", diagnostics)
	}
	return plan
}

func canonicalRecoverTestPath(t *testing.T, path string) string {
	t.Helper()
	abs, err := filepath.Abs(path)
	if err != nil {
		t.Fatalf("absolute path for %s: %v", path, err)
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		t.Fatalf("resolve path for %s: %v", abs, err)
	}
	return resolved
}

func inventoryDirectory(t *testing.T, root string) map[string]fileSnapshot {
	t.Helper()
	inventory := map[string]fileSnapshot{}
	if err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		bytes, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		inventory[rel] = fileSnapshot{Bytes: bytes, Mode: info.Mode(), MTime: info.ModTime()}
		return nil
	}); err != nil {
		t.Fatalf("inventory %s: %v", root, err)
	}
	return inventory
}

func recoverOutputValue(t *testing.T, output, prefix string) string {
	t.Helper()
	for _, line := range strings.Split(output, "\n") {
		if strings.HasPrefix(line, prefix) {
			value := strings.TrimSpace(strings.TrimPrefix(line, prefix))
			if value == "" {
				t.Fatalf("output line %q has empty value", line)
			}
			return value
		}
	}
	t.Fatalf("output missing prefix %q\noutput:\n%s", prefix, output)
	return ""
}

func describeInventory(inventory map[string]fileSnapshot) string {
	paths := make([]string, 0, len(inventory))
	for path := range inventory {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	parts := make([]string, 0, len(paths))
	for _, path := range paths {
		entry := inventory[path]
		parts = append(parts, fmt.Sprintf("%s bytes=%d mode=%s mtime=%s", path, len(entry.Bytes), entry.Mode, entry.MTime.Format(time.RFC3339Nano)))
	}
	return strings.Join(parts, "; ")
}
