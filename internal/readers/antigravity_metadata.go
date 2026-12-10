package readers

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/pablontiv/picokit/pathsec"
)

type antigravityMetadata struct {
	id, cwd string
	nested  bool
}

// antigravitySummary binds the physical transcript directory to a row in the
// adjacent profile's summary table. The directory name alone is not identity.
// An absent, unsupported or unsafe summary never blocks transcript ingestion.
func antigravitySummary(ctx context.Context, path string, roots []string) antigravityMetadata {
	physical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return antigravityMetadata{}
	}
	logs := filepath.Dir(physical)
	generated := filepath.Dir(logs)
	session := filepath.Dir(generated)
	brain := filepath.Dir(session)
	if filepath.Base(physical) != "transcript_full.jsonl" || filepath.Base(logs) != "logs" ||
		filepath.Base(generated) != ".system_generated" || filepath.Base(brain) != "brain" {
		return antigravityMetadata{}
	}
	id := filepath.Base(session)
	candidate := filepath.Join(filepath.Dir(brain), "conversation_summaries.db")
	if !antigravitySummaryInside(candidate, roots) {
		return antigravityMetadata{}
	}
	info, err := os.Lstat(candidate)
	if err != nil || !info.Mode().IsRegular() || !antigravityCheckpointed(candidate) {
		return antigravityMetadata{}
	}

	// Immutable avoids creating or touching SQLite sidecars. Do not read an
	// observed hot journal/WAL this way: it may hide newer committed metadata.
	name := filepath.ToSlash(candidate)
	if filepath.VolumeName(candidate) != "" && !strings.HasPrefix(name, "/") {
		name = "/" + name
	}
	dsn := url.URL{Scheme: "file", Path: name, RawQuery: "mode=ro&immutable=1&_pragma=trusted_schema(OFF)"}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return antigravityMetadata{}
	}
	defer db.Close()
	var workspace, parent sql.NullString
	var depth sql.NullInt64
	var duplicates int
	err = db.QueryRowContext(ctx, `SELECT workspace_uris, nesting_depth, parent_conversation_id, COUNT(*)
		FROM conversation_summaries WHERE conversation_id = ? COLLATE BINARY
		AND EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'conversation_summaries' AND type = 'table' AND rootpage > 0)`, id).
		Scan(&workspace, &depth, &parent, &duplicates)
	if err != nil || duplicates != 1 {
		return antigravityMetadata{}
	}
	if after, err := os.Lstat(candidate); err != nil || !os.SameFile(info, after) ||
		after.Size() != info.Size() || !after.ModTime().Equal(info.ModTime()) || !antigravityCheckpointed(candidate) {
		return antigravityMetadata{}
	}
	return antigravityMetadata{id: id, cwd: antigravityWorkspace(workspace.String), nested: depth.Int64 > 0 || parent.String != ""}
}

func antigravityCheckpointed(path string) bool {
	for _, suffix := range []string{"-wal", "-journal", "-shm"} {
		info, err := os.Lstat(path + suffix)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() || suffix != "-shm" && info.Size() != 0 {
			return false
		}
	}
	return true
}

func antigravitySummaryInside(path string, roots []string) bool {
	home, _ := os.UserHomeDir()
	for _, root := range roots {
		if root == "~" {
			root = home
		} else if tail, ok := strings.CutPrefix(root, "~/"); ok {
			root = filepath.Join(home, tail)
		}
		absRoot, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		physicalRoot, err := filepath.EvalSymlinks(absRoot)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(physicalRoot, path)
		if err == nil {
			if resolved, _, err := pathsec.ResolveInside(physicalRoot, rel); err == nil && resolved == path {
				return true
			}
		}
	}
	return false
}

func antigravityWorkspace(raw string) string {
	var workspaces []string
	if json.Unmarshal([]byte(raw), &workspaces) != nil || len(workspaces) == 0 {
		return ""
	}
	u, err := url.Parse(workspaces[0])
	if err != nil || !strings.HasPrefix(workspaces[0], "file://") || u.Host != "" && u.Host != "localhost" ||
		u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.ContainsRune(u.Path, 0) {
		return ""
	}
	path := filepath.FromSlash(u.Path)
	if len(path) >= 3 && path[0] == filepath.Separator && filepath.VolumeName(path[1:]) != "" {
		path = path[1:] // file:///C:/... on Windows
	}
	if !filepath.IsAbs(path) {
		return ""
	}
	return filepath.Clean(path)
}
