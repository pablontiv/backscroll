package services

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/pablontiv/backscroll/internal/sequences"
	"github.com/pablontiv/backscroll/internal/storage"
)

func TestQueryServiceListAndPatternPages(t *testing.T) {
	t.Setenv("BACKSCROLL_CONFIG_DIR", t.TempDir())
	path := filepath.Join(t.TempDir(), "index.db")
	db, err := storage.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	stamp := "2026-01-12T00:00:00Z"
	failure := true
	if err := db.SyncFiles([]storage.IndexedFile{{
		SourcePath: "/synthetic.jsonl", Source: "session", Project: "p", Hash: "fixture",
		Messages: []storage.IndexedMessage{
			{UUID: "one", Ordinal: 0, Timestamp: stamp, ContentType: "tool", ToolName: "Bash", CommandHead: "go", IsError: &failure, Text: "Bash command=go test"},
			{UUID: "two", Ordinal: 1, Timestamp: stamp, ContentType: "tool", ToolName: "Bash", CommandHead: "git", Text: "Bash command=git status"},
			{UUID: "three", Ordinal: 2, Timestamp: stamp, ContentType: "tool", IsError: &failure, Text: "error: cannot find package /tmp/a/b.go"},
		},
	}}); err != nil {
		t.Fatal(err)
	}
	ro, err := storage.OpenReadOnly(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ro.Close() })
	q, ctx := QueryService{DB: ro}, t.Context()
	if rows, err := q.List(ctx, storage.ListOptions{Project: "p", Limit: 1}); err != nil || len(rows) != 1 || rows[0].Path != "/synthetic.jsonl" {
		t.Fatalf("list: %v, %v", rows, err)
	}
	opts := storage.AggregateOptions{Project: "p", StartDate: "2026-01-12", EndDate: "2026-01-13", Limit: 1}
	if rows, err := q.Commands(ctx, opts); err != nil || len(rows) != 1 || rows[0].CommandHead != "git" {
		t.Fatalf("commands: %v, %v", rows, err)
	}
	if rows, census, err := q.Failures(ctx, opts); err != nil || len(rows) != 1 || census.TotalEvents != 2 || census.SignalledEvents != 1 || rows[0].SignalledEvents != 1 {
		t.Fatalf("failures: %v, %v, %v", rows, census, err)
	}
	if rows, err := q.Templates(ctx, storage.TemplateQueryOpts{MinSupport: 1, Project: "p"}); err != nil || len(rows) != 1 {
		t.Fatalf("templates: %v, %v", rows, err)
	}
	if rows, err := q.Corrections(ctx, storage.CorrectionAggOpts{Project: "p"}); err != nil || len(rows) != 0 {
		t.Fatalf("corrections: %v, %v", rows, err)
	}
	seqOpts := storage.LoadSequencesOpts{Project: "p"}
	rows, count, err := q.Sequences(ctx, seqOpts, 1, 0, 0, 1, 0)
	if err != nil || len(rows) != 1 || count != 1 {
		t.Fatalf("sequences: %v, %d sessions, %v", rows, count, err)
	}
	want := []SequencePattern{{Pattern: "SHELL_OTHER → GIT", Support: 1, Share: "100.0%"}}
	if got := FormatSequencePatterns(rows, count); !reflect.DeepEqual(got, want) {
		t.Fatalf("sequence render = %v; want %v", got, want)
	}
	if rows, _, err := q.Sequences(ctx, seqOpts, 0, 0, 0, 1, 0); err != nil || len(rows) != 0 {
		t.Fatalf("default support: %v, %v", rows, err)
	}
	if got := PatternPage(rows, 0, 2); len(got) != 0 {
		t.Fatalf("overrun offset: %v", got)
	}
	if got := PatternPage([]sequences.Pattern{{}, {}}, 1, 0); len(got) != 1 {
		t.Fatalf("limited page: %v", got)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, _, err := q.Sequences(canceled, seqOpts, 1, 2, 6, 1, 0); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled sequences: %v", err)
	}
}
