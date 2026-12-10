package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/pablontiv/backscroll/internal/storage"
)

func TestPatternsDateBounds(t *testing.T) {
	dbPath, cleanup := testEnv(t)
	defer cleanup()
	seedDatedPatterns(t, dbPath)

	const after = "2026-01-12"
	const before = "2026-01-19T01:00:00+01:00"
	for _, query := range []struct {
		kind  string
		trend bool
	}{
		{kind: "commands"}, {kind: "commands", trend: true},
		{kind: "failures"}, {kind: "failures", trend: true},
		{kind: "templates"}, {kind: "corrections"}, {kind: "sequences"},
	} {
		name := query.kind
		base := []string{"patterns", "--kind", query.kind, "--all-projects", "--json", "--min-support", "1", "--min-length", "1", "--max-length", "1"}
		unbounded := 5
		if query.trend {
			name += "-trend"
			base = append(base, "--trend")
			unbounded-- // Trends always exclude undated events.
		}
		t.Run(name, func(t *testing.T) {
			for _, tc := range []struct {
				name string
				args []string
				want int
			}{
				{"unbounded", nil, unbounded},
				{"after", []string{"--after", after}, 3},
				{"before", []string{"--before", before}, 3},
				{"half-open", []string{"--after", after, "--before", before}, 2},
				{"fractional", []string{"--after", "2026-01-12T00:00:00.000000001Z", "--before", before}, 1},
				{"empty", []string{"--after", after, "--before", "2026-01-12T00:00:00Z"}, 0},
			} {
				t.Run(tc.name, func(t *testing.T) {
					stdout, stderr, err := runCmd(append(base, tc.args...)...)
					if err != nil {
						t.Fatalf("patterns: %v; stderr: %s", err, stderr)
					}
					assertPatternDateEvents(t, query.kind, stdout, tc.want)
				})
			}
		})
	}
}

func assertPatternDateEvents(t *testing.T, kind, stdout string, want int) {
	t.Helper()
	type pattern struct {
		Count       int `json:"count"`
		Occurrences int `json:"occurrence_count"`
		Support     int `json:"support"`
	}
	var result struct {
		TotalEvents int       `json:"total_events"`
		Patterns    []pattern `json:"patterns"`
		Trends      []struct {
			Patterns []pattern `json:"patterns"`
		} `json:"trends"`
	}
	if err := json.Unmarshal([]byte(stdout), &result); err != nil {
		t.Fatalf("decode %q: %v", stdout, err)
	}
	patterns := result.Patterns
	for _, week := range result.Trends {
		patterns = append(patterns, week.Patterns...)
	}
	got := 0
	for _, p := range patterns {
		switch kind {
		case "templates":
			got += p.Occurrences
		case "corrections":
			got++
		case "sequences":
			got += p.Support
		default:
			got += p.Count
		}
	}
	if got != want || (kind == "failures" && result.TotalEvents != want) {
		t.Fatalf("got %d events, want %d; output: %s", got, want, stdout)
	}
}

func seedDatedPatterns(t *testing.T, dbPath string) {
	t.Helper()
	db, err := storage.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	var files []storage.IndexedFile
	for i, stamp := range []string{
		"2026-01-11T23:59:59.999999999Z", // just before the lower bound
		"2026-01-11T19:00:00-05:00",      // inclusive lower bound in another zone
		"2026-01-12T00:00:01Z",           // inside
		"2026-01-19T00:00:00Z",           // exclusive upper bound
		"",                               // undated
	} {
		id := fmt.Sprintf("dated-%d", i)
		files = append(files, storage.IndexedFile{SourcePath: "/fixtures/" + id + ".jsonl", Source: "session", Hash: id, Project: "p",
			Messages: []storage.IndexedMessage{
				{Ordinal: 0, UUID: id + "-call", Timestamp: stamp, Role: "assistant", ContentType: "tool", Text: "Bash command=go test", ToolName: "Bash", CommandHead: "go", IsError: boolPtr(true), ExtractionVersion: storage.CurrentExtractionVersion},
				{Ordinal: 1, UUID: id + "-result", Timestamp: stamp, Role: "tool", ContentType: "tool", Text: "error: cannot find package /tmp/a/b.go", IsError: boolPtr(true), ExtractionVersion: storage.CurrentExtractionVersion},
				{Ordinal: 2, UUID: id + "-prose", Timestamp: stamp, Role: "user", ContentType: "text", Text: "fixture prose", ExtractionVersion: storage.CurrentExtractionVersion},
			}})
	}
	if err := db.SyncFiles(files); err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if _, err := db.DB().Exec(`INSERT INTO correction_signals (source_path, ordinal, item_uuid, detector, confidence, extraction_version) VALUES (?, 2, ?, 'test', 0.9, ?)`, f.SourcePath, f.Messages[2].UUID, storage.CurrentExtractionVersion); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPatternsInvalidDatesBeforeStartup(t *testing.T) {
	dbPath, _ := setupSequencesHermeticEmptyInputEnv(t)
	for _, kind := range []string{"commands", "failures", "templates", "corrections", "sequences"} {
		for _, bound := range []struct{ flag, value string }{
			{"--after", "2026-02-30"},
			{"--before", "2026-01-19T00:00:00"},
		} {
			t.Run(kind+"/"+bound.flag, func(t *testing.T) {
				stdout, _, err := runCmd("patterns", "--kind", kind, "--all-projects", "--json", bound.flag, bound.value)
				if err == nil || !strings.Contains(err.Error(), "invalid "+bound.flag) || stdout != "" {
					t.Fatalf("stdout=%q err=%v, want early %s error", stdout, err, bound.flag)
				}
				for _, p := range []string{dbPath, dbPath + ".startup-sync.lock"} {
					if _, err := os.Lstat(p); !os.IsNotExist(err) {
						t.Fatalf("invalid invocation touched %s: %v", p, err)
					}
				}
			})
		}
	}
}
