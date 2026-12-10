package readers

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pablontiv/backscroll/internal/input_config"
)

func antigravityFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "tests", "fixtures", "antigravity-"+name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func antigravityTranscript(t *testing.T, root, id string, data []byte) string {
	t.Helper()
	path := filepath.Join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func antigravityTestSummary(t *testing.T, root string) string {
	t.Helper()
	path := filepath.Join(root, "conversation_summaries.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, execErr := db.Exec(string(antigravityFixture(t, "summaries.sql")))
	if err := errors.Join(execErr, db.Close()); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAntigravityParse(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	path := antigravityTranscript(t, root, "agy-fixture", antigravityFixture(t, "full.jsonl"))
	summary := antigravityTestSummary(t, root)
	before, err := os.ReadFile(summary)
	if err != nil {
		t.Fatal(err)
	}
	r := &AntigravityReader{}
	def := input_config.InputDefinition{Discover: input_config.DiscoverConfig{Roots: []string{root}}}
	parsed, err := r.Parse(t.Context(), path, def)
	if err != nil || len(parsed.Records) != 6 {
		t.Fatalf("default parse: %+v, %v", parsed, err)
	}
	def.Decode.IndexReasoning = true
	parsed, err = r.Parse(t.Context(), path, def)
	if err != nil || len(parsed.Records) != 7 {
		t.Fatalf("reasoning parse: %+v, %v", parsed, err)
	}
	for i, want := range []struct{ kind, role, origin, field string }{
		{"1#text", "user", "human", "text"}, {"2#text", "assistant", "assistant", "text"},
		{"2#reasoning", "reasoning", "assistant", "reasoning"}, {"2#call:0", "assistant", "assistant", "tool"},
		{"2#call:1", "assistant", "assistant", "tool"}, {"3#result", "tool", "automation", "tool"}, {"4#result", "tool", "automation", "tool"},
	} {
		m := parsed.Records[i]
		if m.UUID != "antigravity:agy-fixture:step:"+want.kind || m.SessionID != "agy-fixture" || m.Cwd != parsed.Cwd ||
			m.Role != want.role || string(m.Origin) != want.origin || m.ContentType != want.field || strings.Contains(m.Content, "agyignored") {
			t.Errorf("record %d: %+v", i, m)
		}
	}
	human, call, echo, output, echoOutput := parsed.Records[0], parsed.Records[3], parsed.Records[4], parsed.Records[5], parsed.Records[6]
	if human.Content != "agyhumanquartz <custom>keep this</custom>" || !human.Timestamp.Equal(time.Date(2026, 9, 1, 12, 0, 1, 0, time.UTC)) {
		t.Fatalf("human: %+v", human)
	}
	if filepath.Separator == '/' && parsed.Cwd != "/workspace/agy fixture" {
		t.Fatalf("workspace: %q", parsed.Cwd)
	}
	if call.ToolName != "run_command" || call.CommandHead != "printf" || !strings.Contains(call.Content, "WaitMsBeforeAsync=500") ||
		call.ExitCode == nil || *call.ExitCode != 7 || call.IsError == nil || !*call.IsError || output.ExitCode != call.ExitCode || output.SearchEcho {
		t.Fatalf("failed command: %+v, output: %+v", call, output)
	}
	if echo.CommandHead != "backscroll" || !echo.SearchEcho || !echoOutput.SearchEcho || echo.ExitCode == nil || *echo.ExitCode != 0 || echo.IsError == nil || *echo.IsError {
		t.Fatalf("echo command: %+v, output: %+v", echo, echoOutput)
	}
	hash, err := r.Hash(t.Context(), path)
	if err != nil || hash == "" || hash != parsed.Hash {
		t.Fatalf("hash: %q, parse hash %q, err %v", hash, parsed.Hash, err)
	}
	after, err := os.ReadFile(summary)
	if err != nil || string(after) != string(before) {
		t.Fatalf("provider database changed: %v", err)
	}
}

func TestAntigravityMetadataBoundaries(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	fixture := antigravityFixture(t, "full.jsonl")
	path := antigravityTranscript(t, root, "agy-fixture", fixture)
	r := &AntigravityReader{}
	inside := input_config.InputDefinition{Discover: input_config.DiscoverConfig{Roots: []string{root}}}
	fallback := func(path string, def input_config.InputDefinition) {
		t.Helper()
		parsed, err := r.Parse(t.Context(), path, def)
		if err != nil || len(parsed.Records) != 6 || parsed.Records[0].UUID != "" || parsed.Records[0].SessionID != "" || parsed.Cwd != "" {
			t.Fatalf("expected UUID-less fallback: %+v, %v", parsed, err)
		}
	}
	fallback(path, inside)
	summary := antigravityTestSummary(t, root)
	for _, id := range []string{"agy-depth-child", "agy-parent-child"} {
		child := antigravityTranscript(t, root, id, fixture)
		if got, err := r.Parse(t.Context(), child, inside); err != nil || len(got.Records) != 0 || got.Hash == "" {
			t.Fatalf("nested %s: %+v, %v", id, got, err)
		}
	}
	fallback(antigravityTranscript(t, root, "unverified", fixture), inside)
	fallback(path, input_config.InputDefinition{Discover: input_config.DiscoverConfig{Roots: []string{filepath.Join(root, "brain")}}})
	remote := antigravityTranscript(t, root, "agy-remote", fixture)
	if got, err := r.Parse(t.Context(), remote, inside); err != nil || len(got.Records) != 6 || got.Records[0].SessionID != "agy-remote" || got.Cwd != "" {
		t.Fatalf("non-local workspace supplied cwd or lost verified ID: %+v, %v", got, err)
	}
	if err := os.WriteFile(summary+"-wal", []byte("uncheckpointed"), 0600); err != nil {
		t.Fatal(err)
	}
	fallback(path, inside)
	if err := os.Remove(summary + "-wal"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(summary, []byte("not SQLite"), 0600); err != nil {
		t.Fatal(err)
	}
	fallback(path, inside)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := r.Parse(ctx, path, inside); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled parse: %v", err)
	}
}

func TestAntigravityPairing(t *testing.T) {
	t.Parallel()
	const planner = `{"step_index":1,"type":"PLANNER_RESPONSE","source":"MODEL","tool_calls":[{"name":"run_command","args":{"CommandLine":"backscroll search --text echo"}},{"name":"read_file","args":{"Path":"notes.md"}}]}`
	generic := func(step int, status, text string) string {
		return fmt.Sprintf(`{"step_index":%d,"type":"GENERIC","source":"MODEL","status":%q,"content":%q}`, step, status, text)
	}
	// Put the header beyond the storage cap, but before the native output boundary.
	first := generic(2, "DONE", strings.Repeat("x", 4100)+"\nCommand exited with code 13.\nCommand output:\nhello")
	second := generic(3, "INVALID", "unavailable")
	for _, tc := range []struct {
		name string
		body []string
		want bool
	}{
		{"exact", []string{first, second}, true},
		{"short", []string{first}, false},
		{"extra", []string{first, second, generic(4, "DONE", "extra")}, false},
		{"gap", []string{first, generic(4, "INVALID", "gap")}, false},
		{"interleaved", []string{first, `{"type":"CHECKPOINT","step_index":3}`, generic(4, "DONE", "later")}, false},
		{"malformed", []string{first, "{", second}, false},
		{"wrong-source", []string{first, strings.Replace(second, "MODEL", "SYSTEM", 1)}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := antigravityTranscript(t, t.TempDir(), "snapshot", []byte(planner+"\n"+strings.Join(tc.body, "\n")))
			parsed, err := (&AntigravityReader{}).Parse(t.Context(), path, input_config.InputDefinition{})
			if err != nil || len(parsed.Records) < 3 {
				t.Fatalf("parse: %+v, %v", parsed, err)
			}
			call, read, out := parsed.Records[0], parsed.Records[1], parsed.Records[2]
			if len(out.Content) != MaxToolTextLen || (!tc.want && (call.IsError != nil || call.ExitCode != nil || read.IsError != nil || out.SearchEcho)) {
				t.Fatalf("invalid or unbounded pairing: %+v, %+v", call, read)
			}
			if tc.want && (call.IsError == nil || !*call.IsError || call.ExitCode == nil || *call.ExitCode != 13 || read.IsError == nil || !*read.IsError || read.ExitCode != nil || !out.SearchEcho) {
				t.Fatalf("missing outcomes: %+v, %+v", call, read)
			}
		})
	}
	for _, tc := range []struct{ status, content string }{
		{"RUNNING", "Command exited with code 8."},
		{"CANCELED", "Command exited with code 8."},
		{"DONE", "Command output:\nCommand exited with code 8."},
		{"DONE", "unstructured tool output\nCommand exited with code 8."},
		{"DONE", "Command exited with code 8.\nCommand exited with code 0.\nCommand output:"},
		{"", "unstructured"},
	} {
		if code, failed := antigravityOutcome("run_command", antigravityResult{status: tc.status, content: tc.content}); code != nil || failed != nil {
			t.Fatalf("status %q or stdout invented outcome for %q", tc.status, tc.content)
		}
	}
}

func TestAntigravityExactWrappers(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ in, want string }{
		{"<user_request>keep <runtime_info extra='yes'>custom</runtime_info></user_request>", "keep <runtime_info extra='yes'>custom</runtime_info>"},
		{"before <USER_REQUEST>literal</USER_REQUEST> after", "before <USER_REQUEST>literal</USER_REQUEST> after"},
		{"before <runtime_info>unclosed", "before <runtime_info>unclosed"},
	} {
		if got := unwrapAntigravityUser(tc.in); got != tc.want {
			t.Errorf("unwrap %q = %q, want %q", tc.in, got, tc.want)
		}
	}
}
