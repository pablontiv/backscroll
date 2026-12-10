package storage

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Exercise the production API on a real temporary database, including read-only validation.
func TestValidateFTSMembershipReadOnly(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, statement, want string }{
		{"healthy", "", ""},
		{"missing prose", "INSERT INTO messages_fts(messages_fts,rowid,text) SELECT 'delete',id,text FROM search_items WHERE ordinal=0", "messages_fts FTS membership: 1 missing"},
		{"missing tool", "INSERT INTO tool_fts(tool_fts,rowid,text) SELECT 'delete',id,text FROM search_items WHERE ordinal=1", "tool_fts FTS membership: 1 missing"},
		{"missing tool with zero docsize", `INSERT INTO tool_fts(tool_fts,rowid,text) SELECT 'delete',id,text FROM search_items WHERE ordinal=1;
		 INSERT INTO tool_fts(rowid,text) SELECT id,'ab' FROM search_items WHERE ordinal=1`, "tool_fts FTS membership: 1 missing"},
		{"missing Unicode prose", "INSERT INTO messages_fts(messages_fts,rowid,text) SELECT 'delete',id,text FROM search_items WHERE ordinal=6", "messages_fts FTS membership: 1 missing"},
		{"missing Unicode trigram", "INSERT INTO tool_fts(tool_fts,rowid,text) SELECT 'delete',id,text FROM search_items WHERE ordinal=8", "tool_fts FTS membership: 1 missing"},
		{"tool in prose", "INSERT INTO messages_fts(rowid,text) SELECT id,text FROM search_items WHERE ordinal=1", "messages_fts FTS membership: 1 unexpected (wrong routing or orphan postings)"},
		{"prose in tool", "INSERT INTO tool_fts(rowid,text) SELECT id,text FROM search_items WHERE ordinal=0", "tool_fts FTS membership: 1 unexpected (wrong routing or orphan postings)"},
		{"generic rebuild", "INSERT INTO messages_fts(messages_fts) VALUES('rebuild')", "messages_fts FTS membership:"},
		{"orphan tool posting", "INSERT INTO tool_fts(rowid,text) VALUES(99999,'orphan posting')", "tool_fts FTS membership: 1 unexpected (wrong routing or orphan postings) documents (first search_items rowid=99999)"},
		{"orphan prose posting", "INSERT INTO messages_fts(rowid,text) VALUES(99999,'orphan posting')", "messages_fts FTS membership: 1 unexpected (wrong routing or orphan postings) documents (first search_items rowid=99999)"},
		{"orphan tool posting without docsize", `INSERT INTO tool_fts(rowid,text) VALUES(99999,'orphan posting');
		 INSERT INTO tool_fts(tool_fts,rowid,text) VALUES('delete',99999,'orphan')`, "tool_fts FTS membership: document/token totals disagree"},
		{"orphan prose posting without docsize", `INSERT INTO messages_fts(rowid,text) VALUES(99999,'orphan posting');
		 INSERT INTO messages_fts(messages_fts,rowid,text) VALUES('delete',99999,'orphan')`, "messages_fts FTS membership: document/token totals disagree"},
		{"zero-token entries need no postings", `INSERT INTO messages_fts(messages_fts,rowid,text) SELECT 'delete',id,text FROM search_items WHERE ordinal=2;
		 INSERT INTO tool_fts(tool_fts,rowid,text) SELECT 'delete',id,text FROM search_items WHERE ordinal IN (3,7);
		 INSERT INTO tool_fts(rowid,text) VALUES(99999,'ab')`, ""},
		{"postings under punctuation-only prose", "INSERT INTO messages_fts(rowid,text) SELECT id,'extra' FROM search_items WHERE ordinal=4", "messages_fts FTS membership: 1 unexpected (tokenless content has postings)"},
		{"postings under sub-trigram tool text", "INSERT INTO tool_fts(rowid,text) SELECT id,'extra' FROM search_items WHERE ordinal=3", "tool_fts FTS membership: 1 unexpected (tokenless content has postings)"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "index.db")
			db, err := Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if err := db.SyncFiles([]IndexedFile{{SourcePath: "fixture.jsonl", Source: "session", Hash: "fixture", Messages: []IndexedMessage{
				{Ordinal: 0, Text: "healthy prose words", ContentType: "text"},
				{Ordinal: 1, Text: "command tool output", ContentType: "tool"},
				{Ordinal: 2, Text: "", ContentType: "text"},
				{Ordinal: 3, Text: "ab", ContentType: "tool"},
				{Ordinal: 4, Text: "!!!", ContentType: "code"},
				{Ordinal: 5, Text: "reasoning proof", ContentType: "reasoning"},
				{Ordinal: 6, Text: "日本語", ContentType: "text"},
				{Ordinal: 7, Text: "日本", ContentType: "tool"},
				{Ordinal: 8, Text: "日本語", ContentType: "tool"},
			}}}); err != nil {
				t.Fatal(err)
			}
			if tc.statement != "" {
				if _, err := db.DB().Exec(tc.statement); err != nil {
					t.Fatal(err)
				}
			}
			ro, err := OpenReadOnly(path)
			if err != nil {
				t.Fatal(err)
			}
			defer ro.Close()
			// Check the same connection that may have created a tokenizer probe.
			ro.DB().SetMaxOpenConns(1)
			for range 2 { // Validation must not repair corruption or leave temporary objects behind.
				err = ro.Validate()
				if tc.want == "" {
					if err != nil {
						t.Fatal(err)
					}
				} else if err == nil || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "rebuild") {
					t.Fatalf("expected actionable corruption diagnostic, got %v", err)
				}
				var objects int
				if err := ro.DB().QueryRow(`SELECT COUNT(*) FROM sqlite_temp_schema`).Scan(&objects); err != nil {
					t.Fatal(err)
				}
				if objects != 0 {
					t.Fatalf("validation left %d temporary schema objects", objects)
				}
			}
		})
	}
}

func newValidationFixture(tb testing.TB, documents int) *Database {
	tb.Helper()
	path := filepath.Join(tb.TempDir(), "index.db")
	db, err := Open(path)
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = db.Close() })
	file := IndexedFile{SourcePath: "fixture.jsonl", Source: "session", Hash: "fixture"}
	for i := range documents {
		kind, text := "tool", strings.Repeat("2026-12-10T12:29:18Z OK parsed /project/internal/storage/query_fixture.go \n", 24)
		if i%6 == 0 {
			kind, text = "text", strings.Repeat("We verified search results against the session index before deployment. ", 6)
		}
		file.Messages = append(file.Messages, IndexedMessage{Ordinal: i, ContentType: kind, Text: fmt.Sprintf("entry %07d: %s", i, text)})
	}
	if err := db.SyncFiles([]IndexedFile{file}); err != nil {
		tb.Fatal(err)
	}
	ro, err := OpenReadOnly(path)
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = ro.Close() })
	return ro
}

func TestValidateFTSMembershipLargeFixture(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping multi-thousand-document FTS fixture")
	}
	db := newValidationFixture(t, 5000)
	// Every row in this fixture has conclusive token evidence. Unlike mode=ro,
	// query_only also rejects TEMP writes: the old scratch corpus rebuild and
	// instance vocabulary creation would both fail. This exercises the handler,
	// independently of vocabulary DDL linked into the binary for migrations.
	db.DB().SetMaxOpenConns(1)
	if _, err := db.DB().Exec(`PRAGMA query_only=ON`); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	if err := db.Validate(); err != nil {
		t.Fatal(err)
	}
	// The benchmark demonstrates sub-second validation; use a looser test
	// threshold to allow for contention on shared CI workers.
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		t.Fatalf("validate took %v for 5000 documents", elapsed)
	} else {
		t.Logf("validated 5000 documents in %v", elapsed)
	}
}

func BenchmarkValidateFTSMembership(b *testing.B) {
	for _, documents := range []int{2500, 5000, 10000} {
		b.Run(fmt.Sprint(documents), func(b *testing.B) {
			db := newValidationFixture(b, documents)
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				if err := db.Validate(); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
