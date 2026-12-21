package main

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/pablontiv/backscroll/internal/storage"
)

func TestCorrectionsCalibrationSynthetic(t *testing.T) {
	// Reuse the Go cache before isolating HOME. Build without a C compiler:
	// Go can otherwise select cgo for standard-library dependencies.
	extractor := filepath.Join(t.TempDir(), "calibration-extract.exe")
	build := exec.Command("go", "build", "-mod=readonly", "-buildvcs=false", "-o", extractor, "./scripts/calibration-extract")
	build.Dir = "../.."
	build.Env = append(os.Environ(), "CGO_ENABLED=0", "GOPROXY=off")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build calibration extractor: %v\n%s", err, out)
	}
	dbPath, _ := testEnv(t)
	root := installClaudeFixturePreset(t)
	source := filepath.Join(root, "synthetic", "claude.jsonl")
	raw, err := os.ReadFile(filepath.Join(fixturesDir(), "corrections-calibration", "claude.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, source, string(raw))

	invoke := func(args ...string) string {
		t.Helper()
		out, stderr, err := runCmd(args...)
		if err != nil {
			t.Fatalf("%v: %v\n%s", args, err, stderr)
		}
		return out
	}
	pending := func() []storage.CorrectionCandidate {
		t.Helper()
		out := invoke("patterns", "--kind", "corrections", "--origin", "human", "--min-confidence", "0.4", "--pending", "--batch", "10", "--all-projects", "--json")
		var result struct {
			Patterns []storage.CorrectionCandidate `json:"patterns"`
		}
		if err := json.Unmarshal([]byte(out), &result); err != nil {
			t.Fatalf("decode pending candidates: %v\n%s", err, out)
		}
		return result.Patterns
	}
	if got := pending(); len(got) != 4 {
		t.Fatalf("initial human pending candidates = %+v, want four", got)
	}

	worksheet := filepath.Join(t.TempDir(), "synthetic.csv")
	cmd := exec.Command(extractor, "--database", dbPath,
		"--total", "8", "--per-detector", "2", "--per-session", "2", "--output", worksheet)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if out, err := cmd.Output(); err != nil {
		t.Fatalf("extract worksheet: %v\n%s\n%s", err, out, &stderr)
	}
	wantShortfalls := []string{
		"Requested 2 denial, found 1",
		"Requested 2 interrupt, found 1",
		"Requested 2 lexicon, found 1",
		"Requested 2 rephrase, found 1",
	}
	shortfalls := strings.Split(strings.TrimSpace(stderr.String()), "\n")
	slices.Sort(shortfalls)
	if !slices.Equal(shortfalls, wantShortfalls) {
		t.Fatalf("extractor shortfalls = %q, want %q", shortfalls, wantShortfalls)
	}
	data, err := os.ReadFile(worksheet)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(bytes.NewReader(data)).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 5 || !slices.Equal(rows[0], []string{
		"uuid", "kind", "label", "detector", "confidence", "source_path", "ordinal", "session_tag",
		"text_preview", "labeling_window_before", "labeling_window_after",
	}) {
		t.Fatalf("unexpected worksheet: %s", data)
	}
	want := []struct{ uuid, detector, score, ordinal string }{
		{"", "denial", "0.4", "4"},
		{"fixture-interrupt", "interrupt", "0.5", "2"},
		{"fixture-lexicon", "lexicon", "0.8", "1"},
		{"fixture-rephrase", "rephrase", "0.6", "7"},
	}
	for i, row := range rows[1:] {
		if w := want[i]; row[0] != w.uuid || row[1] != "correction" || row[2] != "" ||
			row[3] != w.detector || row[4] != w.score || row[5] != source || row[6] != w.ordinal {
			t.Fatalf("worksheet row %d = %q; want blank label and %+v", i, row, w)
		}
	}

	// Exercise both exact identity selectors with fixture-only labels, not judgments.
	for _, row := range [][]string{rows[1], rows[3]} {
		contextArgs := []string{"context", "--before", "0", "--after", "0", "--json"}
		annotateArgs := []string{"annotate", "--kind", row[1], "--label", "fixture-reviewed"}
		if row[0] != "" {
			contextArgs = append(contextArgs, "--uuid", row[0])
			annotateArgs = append(annotateArgs, "--uuid", row[0])
		} else {
			contextArgs = append(contextArgs, "--source-path", row[5], "--ordinal", row[6])
			annotateArgs = append(annotateArgs, "--path", row[5], "--ordinal", row[6])
		}
		out := invoke(contextArgs...)
		var window contextEnvelope
		if err := json.Unmarshal([]byte(out), &window); err != nil || len(window.Records) != 1 ||
			!window.Records[0].IsAnchor || window.Records[0].Text != row[8] {
			t.Fatalf("worksheet anchor mismatch: %v\n%s", err, out)
		}
		invoke(annotateArgs...)
	}

	got := pending()
	if len(got) != 2 || got[0].UUID != "fixture-rephrase" || got[1].UUID != "fixture-interrupt" {
		t.Fatalf("resumed candidates = %+v, want rephrase and interrupt only", got)
	}
	db, err := storage.OpenReadOnly(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, row := range [][]string{rows[1], rows[3]} {
		var label string
		err := db.DB().QueryRow(`SELECT label FROM annotations WHERE source_path=? AND ordinal=? AND kind=?`, row[5], row[6], row[1]).Scan(&label)
		if err != nil || label != "fixture-reviewed" {
			t.Fatalf("persisted label for %s = %q, %v", row[3], label, err)
		}
	}
}
