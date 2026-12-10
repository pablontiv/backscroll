package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/pablontiv/backscroll/internal/storage"
)

func TestAntigravityPresetLifecycle(t *testing.T) {
	dbPath, _ := testEnv(t)
	home := os.Getenv("HOME")
	inputs := filepath.Join(os.Getenv("BACKSCROLL_CONFIG_DIR"), "backscroll", "inputs")
	read := func(path string) []byte {
		t.Helper()
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	cli := func(args ...string) string {
		t.Helper()
		out, stderr, err := runCmd(args...)
		if err != nil {
			t.Fatalf("%v: %v\n%s\n%s", args, err, out, stderr)
		}
		return out
	}
	userManifest := filepath.Join(inputs, "user.inputs.toml")
	const userConfig = "version = 1\n"
	writeFile(t, userManifest, userConfig)
	cli("presets", "install", "--config-home", os.Getenv("BACKSCROLL_CONFIG_DIR"))
	manifest := filepath.Join(inputs, "antigravity.inputs.toml")
	preset := string(read(manifest))
	if preset != string(read(filepath.Join("..", "..", "inputs", "antigravity.inputs.toml"))) || string(read(userManifest)) != userConfig {
		t.Fatal("preset mismatch or user manifest replaced")
	}

	profile := filepath.Join(home, ".t3", "userdata", "providers", "antigravity", "profile", "antigravity-acp")
	standalone := filepath.Join(home, ".gemini", "antigravity-cli")
	logs := func(root, id string) string { return filepath.Join(root, "brain", id, ".system_generated", "logs") }
	source := filepath.Join(logs(profile, "agy-fixture"), "transcript_full.jsonl")
	export := filepath.Join(logs(standalone, "export"), "transcript_full.jsonl")
	const viewBatch = `{"step_index":10,"type":"PLANNER_RESPONSE","source":"MODEL","tool_calls":[{"name":"view_file","args":{"AbsolutePath":"/workspace/agyviewquartz.go"}}]}
{"step_index":11,"type":"GENERIC","source":"MODEL","status":"ERROR","content":"agyviewquartzerr: file does not exist"}
`
	fixture := string(read(filepath.Join(fixturesDir(), "antigravity-full.jsonl"))) + viewBatch
	user := func(text string) string {
		return `{"step_index":12,"type":"USER_INPUT","source":"USER_EXPLICIT","timestamp":"2026-09-01T12:01:00Z","content":"` + text + `"}` + "\n"
	}
	writeFile(t, source, fixture)
	writeFile(t, export, user("agyexportquartz"))
	writeFile(t, filepath.Join(logs(profile, "agy-depth-child"), "transcript_full.jsonl"), user("agychildquartz"))
	writeFile(t, filepath.Join(logs(profile, "agy-fixture"), "transcript.jsonl"), user("agycompactquartz"))
	writeFile(t, filepath.Join(logs(filepath.Join(profile, "steps"), "decoy"), "transcript_full.jsonl"), user("agyprunedquartz"))
	summaryPath := filepath.Join(profile, "conversation_summaries.db")
	summary, err := sql.Open("sqlite", summaryPath)
	if err != nil {
		t.Fatal(err)
	}
	_, schemaErr := summary.Exec(string(read(filepath.Join(fixturesDir(), "antigravity-summaries.sql"))))
	workspace := filepath.ToSlash(filepath.Join(home, "agy-workspace"))
	if !strings.HasPrefix(workspace, "/") {
		workspace = "/" + workspace
	}
	u := url.URL{Scheme: "file", Path: workspace}
	_, updateErr := summary.Exec(`UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = 'agy-fixture'`, `["`+u.String()+`"]`)
	if err := errors.Join(schemaErr, updateErr, summary.Close()); err != nil {
		t.Fatal(err)
	}

	recall := func(marker string, want int, filters ...string) []json.RawMessage {
		t.Helper()
		raw := cli(append([]string{"search", "--text", marker, "--json"}, filters...)...)
		var rows []json.RawMessage
		if err := json.Unmarshal([]byte(raw), &rows); err != nil || len(rows) != want {
			t.Fatalf("search %q: want %d rows, got %s (%v)", marker, want, raw, err)
		}
		return rows
	}
	for _, marker := range []string{"agyhumanquartz", "agyassistantquartz", "agyoutputquartz"} {
		recall(marker, 1, "--project", "agy-workspace", "--source-path", source, "--after", "2026-09-01", "--before", "2026-09-02")
	}
	for _, marker := range []string{"agyreasonquartz", "agyechoquartz", "agyignoredharness", "agychildquartz", "agycompactquartz", "agyprunedquartz"} {
		recall(marker, 0, "--all-projects")
	}
	recall("agyechoquartz", 2, "--all-projects", "--content-type", "tool")
	// Tool search is substring-based: the filename and error marker both
	// match. Filter by role to check each row without relying on BM25 order.
	recall("agyviewquartz", 2, "--all-projects", "--content-type", "tool")
	for _, want := range []struct{ role, uuid, prefix string }{
		{"assistant", "antigravity:agy-fixture:step:10#call:0", "view_file AbsolutePath="},
		{"tool", "antigravity:agy-fixture:step:11#result", "agyviewquartzerr:"},
	} {
		rows := recall("agyviewquartz", 1, "--all-projects", "--content-type", "tool", "--role", want.role, "--fields", "full")
		var got struct{ Role, UUID, Content string }
		if err := json.Unmarshal(rows[0], &got); err != nil || got.Role != want.role || got.UUID != want.uuid || !strings.HasPrefix(got.Content, want.prefix) {
			t.Fatalf("view_file %s: got %s (%v)", want.role, rows[0], err)
		}
	}
	recall("agyexportquartz", 1, "--all-projects")
	if out := cli("patterns", "--kind", "commands", "--project", "agy-workspace", "--json"); !strings.Contains(out, `"command_head":"printf"`) {
		t.Fatalf("missing command pattern: %s", out)
	}
	if out := cli("patterns", "--kind", "failures", "--project", "agy-workspace", "--json"); !strings.Contains(out, `"exit_code":7`) || !strings.Contains(out, `"tool_name":"run_command"`) {
		t.Fatalf("missing failure pattern: %s", out)
	}
	identity := func() int64 {
		t.Helper()
		db, err := storage.OpenReadOnly(dbPath)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var id int64
		var fallback int
		if err := db.DB().QueryRow(`SELECT id FROM search_items WHERE uuid='antigravity:agy-fixture:step:1#text' AND session_id='agy-fixture' AND project_evidence='native_cwd' AND origin='human'`).Scan(&id); err != nil {
			t.Fatal(err)
		}
		if err := db.DB().QueryRow(`SELECT COUNT(*) FROM search_items WHERE source_path=? AND uuid IS NULL AND session_id IS NULL`, export).Scan(&fallback); err != nil || fallback != 1 {
			t.Fatalf("standalone snapshot: %d, %v", fallback, err)
		}
		return id
	}
	id := identity()
	writeFile(t, manifest, strings.Replace(preset, "index_reasoning = false", "index_reasoning = true", 1))
	recall("agyreasonquartz", 1, "--all-projects", "--content-type", "reasoning")

	// A changed byte stream must not become a second UUID-less copy if proof
	// is temporarily unavailable. Restoring it allows normal append replay.
	moved := summaryPath + ".away"
	if err := os.Rename(summaryPath, moved); err != nil {
		t.Fatal(err)
	}
	writeFile(t, source, fixture+user("agyappendquartz"))
	recall("agyappendquartz", 0, "--all-projects")
	recall("agyhumanquartz", 1, "--all-projects")
	if err := os.Rename(moved, summaryPath); err != nil {
		t.Fatal(err)
	}
	writeFile(t, export, user("agyreplacementquartz"))
	recall("agyappendquartz", 1, "--all-projects")
	recall("agyexportquartz", 0, "--all-projects")
	recall("agyreplacementquartz", 1, "--all-projects")
	if err := os.Remove(source); err != nil {
		t.Fatal(err)
	}
	cli("rebuild")
	for _, marker := range []string{"agyhumanquartz", "agyappendquartz", "agyreasonquartz"} {
		recall(marker, 1, "--all-projects")
	}
	if after := identity(); after != id {
		t.Fatalf("stable physical row changed: %d -> %d", id, after)
	}
}
