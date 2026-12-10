package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/pablontiv/backscroll/internal/startuplock"
	"github.com/pablontiv/backscroll/internal/storage"
)

func stripMCPFreshness(payload map[string]any) map[string]any {
	delete(payload, "snapshot_read")
	delete(payload, "sync_status")
	return payload
}

func callStdioTool(t *testing.T, name, args string) (map[string]any, bool, string) {
	t.Helper()
	var out bytes.Buffer
	root := buildRootCmd(&out, io.Discard)
	root.SetIn(strings.NewReader(mcpFrame("tools/call", "backscroll_"+name, args) + "\n"))
	if err := executeRoot(t.Context(), root, []string{"serve", "--stdio"}); err != nil {
		t.Fatal(err)
	}
	return mcpResult(t, out.String())
}

func TestServeStdioDiagnosticStartupClasses(t *testing.T) {
	dbPath, _ := testEnv(t)
	// No snapshot exists yet. Configuration still works under a writer's lease.
	if err := os.Remove(dbPath); err != nil {
		t.Fatal(err)
	}
	writeInputManifest(t, "", "claude", t.TempDir(), []string{"**/*.jsonl"}, []string{"**/excluded.jsonl"})
	lease, acquired, err := startuplock.TryAcquire(dbPath)
	if !acquired || err != nil {
		t.Fatalf("acquire startup lock: %v, acquired=%v", err, acquired)
	}
	t.Cleanup(func() { _ = lease.Release() })

	config, failed, text := callStdioTool(t, "config", `{}`)
	if failed || config["snapshot_read"] != false || config["sync_status"] != "sync_in_progress" {
		t.Fatalf("config follower: %v (%s)", config, text)
	}
	out, stderr, err := runCmd("config", "--json")
	if err != nil || !reflect.DeepEqual(stripMCPFreshness(config), decodeMap(t, out)) {
		t.Fatalf("config mismatch: MCP=%v, CLI=%q stderr=%q err=%v", config, out, stderr, err)
	}
	inputs := config["inputs"].(map[string]any)
	if inputs["mode"] != "declarative" || inputs["count"] != float64(1) {
		t.Fatalf("config lost active manifest: %v", inputs)
	}
	if got, failed, text := callStdioTool(t, "validate", `{}`); !failed || got != nil || !strings.Contains(text, "sync_in_progress") {
		t.Fatalf("validate without a ready snapshot: %v (%s)", got, text)
	}
	if _, err := os.Stat(dbPath); !os.IsNotExist(err) {
		t.Fatalf("tools created a database under contention: %v", err)
	}

	writeFile(t, filepath.Join(os.Getenv("BACKSCROLL_CONFIG_DIR"), "backscroll", "inputs", "broken.inputs.toml"), "invalid = [")
	if got, failed, text := callStdioTool(t, "config", `{}`); !failed || got != nil || !strings.Contains(text, "active_manifest") {
		t.Fatalf("config follower skipped manifest validation: %v (%s)", got, text)
	}
}

func TestServeStdioValidateIntegrityFailure(t *testing.T) {
	dbPath, _ := testEnv(t)
	db, err := storage.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.DB().Exec(`INSERT INTO messages_fts(rowid,text) VALUES(999999,'orphan postings')`); err != nil {
		t.Fatal(err)
	}
	got, failed, text := callStdioTool(t, "validate", `{}`)
	if !failed || got["valid"] != false || !strings.Contains(text, "messages_fts FTS membership") {
		t.Fatalf("validate ignored corruption: %v (%s)", got, text)
	}
	want, stderr, err := runCmd("validate", "--json")
	if err == nil || !reflect.DeepEqual(stripMCPFreshness(got), decodeMap(t, want)) {
		t.Fatalf("validate mismatch: MCP=%v, CLI=%q stderr=%q err=%v", got, want, stderr, err)
	}
}

func TestServeStdioSearchBudgetUsesFieldProjection(t *testing.T) {
	testEnv(t)
	root := t.TempDir()
	writeInputManifest(t, "", "claude", root, []string{"**/*.jsonl"}, nil)
	content := "zephyrquartz " + strings.Repeat("background ", 500)
	writeFile(t, filepath.Join(root, "alpha", "one.jsonl"), fmt.Sprintf(`{"uuid":"one-u","timestamp":"2026-01-12T12:00:00Z","sessionId":"one","cwd":"/work/alpha","type":"user","message":{"role":"user","content":%q}}`+"\n", content))

	for _, tc := range []struct {
		args  string
		count int
	}{
		{`"max_tokens":300`, 1},
		{`"max_tokens":300,"fields":"full"`, 0},
		{`"fields":"full"`, 1},
	} {
		got, failed, text := callStdioTool(t, "search", `{"query":"zephyrquartz","all_projects":true,`+tc.args+`}`)
		if failed || got["count"] != float64(tc.count) || got["omitted"] != float64(1-tc.count) {
			t.Fatalf("search %s: %v (%s), want %d result(s)", tc.args, got, text, tc.count)
		}
	}
}

func TestServeStdioPatternParametersMatchCLI(t *testing.T) {
	dbPath, _ := testEnv(t)
	seedDatedPatterns(t, dbPath)
	db, err := storage.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for i := range 4 {
		if err := db.UpsertAnnotation(fmt.Sprintf("dated-%d-prose", i), "", -1, "correction", "labeled"); err != nil {
			t.Fatal(err)
		}
	}
	var messages []storage.IndexedMessage
	for i, tool := range []string{"Read", "Write", "Read"} {
		messages = append(messages, storage.IndexedMessage{
			Ordinal: i, UUID: fmt.Sprintf("sequence-%d", i), ToolName: tool, Text: tool,
			Timestamp: "2026-02-01T00:00:00Z", Role: "assistant", ContentType: "tool", ExtractionVersion: storage.CurrentExtractionVersion,
		})
	}
	if err := db.SyncFiles([]storage.IndexedFile{{SourcePath: "/fixtures/sequence.jsonl", Project: "p", Source: "session", Hash: "sequence", Messages: messages}}); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		kind, params string
		flags        []string
		count        int
	}{
		{"corrections", `"pending":true`, []string{"--pending"}, 1},
		{"corrections", `"batch":2`, []string{"--batch", "2"}, 2},
		{"corrections", `"batch":1,"limit":3`, []string{"--batch", "1", "--limit", "3"}, 3},
		{"sequences", `"min_length":3,"max_length":3,"min_support":1`, []string{"--min-length", "3", "--max-length", "3", "--min-support", "1"}, 1},
		{"sequences", `"min_length":1,"max_length":1,"min_support":1,"after":"2026-02-01"`, []string{"--min-length", "1", "--max-length", "1", "--min-support", "1", "--after", "2026-02-01"}, 2},
		{"commands", `"trend":true,"after":"2026-01-11","before":"2026-02-01","limit":1,"offset":1`, []string{"--trend", "--after", "2026-01-11", "--before", "2026-02-01", "--limit", "1", "--offset", "1"}, 1},
		{"failures", `"trend":true,"after":"2026-01-12","before":"2026-01-19"`, []string{"--trend", "--after", "2026-01-12", "--before", "2026-01-19"}, 1},
		{"failures", `"trend":true,"after":"2026-02-01"`, []string{"--trend", "--after", "2026-02-01"}, 0},
		{"commands", `"trend":true,"after":"2026-03-01"`, []string{"--trend", "--after", "2026-03-01"}, 0},
		{"commands", `"trend":false,"after":"2026-03-01","pending":true,"batch":1`, []string{"--after", "2026-03-01", "--pending", "--batch", "1"}, 0},
		{"templates", `"after":"2026-03-01","min_length":3`, []string{"--after", "2026-03-01", "--min-length", "3"}, 0},
	} {
		t.Run(tc.kind+"/"+strings.Join(tc.flags, "_"), func(t *testing.T) {
			got, failed, text := callStdioTool(t, "patterns", fmt.Sprintf(`{"kind":%q,"all_projects":true,%s}`, tc.kind, tc.params))
			if failed || got["count"] != float64(tc.count) {
				t.Fatalf("patterns: got %v (%s), want %d patterns", got, text, tc.count)
			}
			out, stderr, err := runCmd(append([]string{"patterns", "--kind", tc.kind, "--all-projects", "--json"}, tc.flags...)...)
			if err != nil || !reflect.DeepEqual(stripMCPFreshness(got), decodeMap(t, out)) {
				t.Fatalf("patterns mismatch: MCP=%v, CLI=%q stderr=%q err=%v", got, out, stderr, err)
			}
		})
	}
}
