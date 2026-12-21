package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/pablontiv/backscroll/internal/storage"
)

func installClaudeFixturePreset(t *testing.T) string {
	t.Helper()
	root := filepath.Join(os.Getenv("HOME"), ".claude", "projects")
	const presetPath = "inputs/claude.inputs.toml"
	preset, err := os.ReadFile(filepath.Join("../..", presetPath))
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(os.Getenv("BACKSCROLL_CONFIG_DIR"), "backscroll", "inputs", "claude.inputs.toml"),
		replaceManifestRoots(t, presetPath, string(preset), root))
	return root
}

func TestWorkspaceAttributionFromParsedCwd(t *testing.T) {
	dbPath, _ := testEnv(t)
	root := installClaudeFixturePreset(t)
	workspaces := t.TempDir()
	nativeRoot := filepath.Join(workspaces, "actual")
	archiveRoot := filepath.Join(root, "archive")
	writeFile(t, filepath.Join(os.Getenv("HOME"), ".config", "backscroll", "projects.toml"), fmt.Sprintf(`
[[projects]]
id = "actual-workspace"
roots = [%q]
[[projects]]
id = "archive-workspace"
roots = [%q]
`, nativeRoot, archiveRoot))
	hintRoot := filepath.Join(nativeRoot, "hinted")
	writeFile(t, filepath.Join(hintRoot, ".backscroll", "project.toml"), "project_id = \"hinted-workspace\"\n")

	cases := []struct {
		id, dir, cwd, project, evidence string
	}{
		{"native-wins", archiveRoot, filepath.Join(nativeRoot, "src"), "actual-workspace", "native_cwd"},
		{"local-hint", archiveRoot, filepath.Join(hintRoot, "src"), "hinted-workspace", "native_cwd"},
		{"unregistered-cwd", archiveRoot, filepath.Join(workspaces, "Side Project!"), "sideproject", "native_cwd"},
		{"missing-cwd-in-registry", archiveRoot, "", "archive-workspace", "registry"},
		{"missing-cwd-outside-registry", filepath.Join(root, "uncatalogued"), "", "missing-cwd-outside-registryjsonl", "path_fallback"},
	}
	for _, tc := range cases {
		// Omitting cwd differs from deriving it from the fixture file path.
		var cwdField string
		if tc.cwd != "" {
			encoded, err := json.Marshal(tc.cwd)
			if err != nil {
				t.Fatal(err)
			}
			cwdField = `,"cwd":` + string(encoded)
		}
		writeFile(t, filepath.Join(tc.dir, tc.id+".jsonl"), fmt.Sprintf(
			`{"type":"user","uuid":%q%s,"message":{"role":"user","content":"Synthetic workspace record."}}`+"\n", tc.id, cwdField))
	}
	if _, stderr, err := runCmd("status", "--json"); err != nil {
		t.Fatalf("startup sync: %v\n%s", err, stderr)
	}
	db, err := storage.OpenReadOnly(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, tc := range cases {
		t.Run(tc.id, func(t *testing.T) {
			var project, evidence string
			if err := db.DB().QueryRow(`SELECT project, project_evidence FROM search_items WHERE uuid=?`, tc.id).Scan(&project, &evidence); err != nil {
				t.Fatal(err)
			}
			if project != tc.project || evidence != tc.evidence {
				t.Fatalf("project/evidence = %q/%q, want %q/%q", project, evidence, tc.project, tc.evidence)
			}
		})
	}
}
