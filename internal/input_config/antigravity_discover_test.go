package input_config

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestAntigravityPrunedDiscovery(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	full := "brain/session/.system_generated/logs/transcript_full.jsonl"
	write := func(rel string) string {
		t.Helper()
		path := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, nil, 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	native := write(full)
	profile := write("profile/antigravity-acp/" + full)
	write("profile/antigravity-acp/" + strings.Replace(full, "transcript_full", "transcript", 1))
	write("profile/conversations/demo.db")
	write("profile/brain/session/unrelated/" + full)
	for _, dir := range []string{"steps", "messages", "tasks", "chunks", "media", "log", "conversations", "mcp", "builtin", "cache"} {
		write("profile/" + dir + "/" + full)
	}
	// Generic recursive discovery fails the depth guard here; the pruned
	// walker must not visit even one descendant of this sibling directory.
	write("profile/log/" + strings.Repeat("d/", maxDiscoveryDepth+1) + "inaccessible.txt")
	cfg := DiscoverConfig{Roots: []string{root}, Include: []string{"**/" + full, "**/*.jsonl"}}
	got, err := DiscoverAntigravityTranscripts(t.Context(), cfg)
	if err != nil || !reflect.DeepEqual(got, []string{native, profile}) {
		t.Fatalf("discover: %v, %v", got, err)
	}
	cfg.Include = []string{"profile/**/transcript_full.jsonl"}
	got, err = DiscoverAntigravityTranscripts(t.Context(), cfg)
	if err != nil || !reflect.DeepEqual(got, []string{profile}) {
		t.Fatalf("include: %v, %v", got, err)
	}
	cfg.Exclude = []string{"**/profile/**"}
	got, err = DiscoverAntigravityTranscripts(t.Context(), cfg)
	if err != nil || len(got) != 0 {
		t.Fatalf("exclude: %v, %v", got, err)
	}
	brainOnly := DiscoverConfig{Roots: []string{filepath.Join(root, "brain")}, Include: []string{"*/.system_generated/logs/transcript_full.jsonl"}}
	if got, err := DiscoverAntigravityTranscripts(t.Context(), brainOnly); err != nil || !reflect.DeepEqual(got, []string{native}) {
		t.Fatalf("brain root without adjacent profile access: %v, %v", got, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := DiscoverAntigravityTranscripts(ctx, cfg); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled discovery: %v", err)
	}
}

func TestAntigravityDiscoverySymlinks(t *testing.T) {
	t.Parallel()
	root, outside := t.TempDir(), t.TempDir()
	full := filepath.Join("brain", "id", ".system_generated", "logs", "transcript_full.jsonl")
	for _, profile := range []string{filepath.Join(root, "profile"), outside} {
		path := filepath.Join(profile, full)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	for alias, target := range map[string]string{"alias": filepath.Join(root, "profile"), "escape": outside} {
		if err := os.Symlink(target, filepath.Join(root, alias)); err != nil {
			t.Skipf("symlinks unavailable: %v", err)
		}
	}
	cfg := DiscoverConfig{Roots: []string{root}, Include: []string{"**/brain/*/.system_generated/logs/transcript_full.jsonl"}}
	got, err := DiscoverAntigravityTranscripts(t.Context(), cfg)
	if err != nil || !reflect.DeepEqual(got, []string{filepath.Join(root, "profile", full)}) {
		t.Fatalf("no-follow discovery: %v, %v", got, err)
	}
	cfg.FollowSymlinks = true
	got, err = DiscoverAntigravityTranscripts(t.Context(), cfg)
	if err != nil || !reflect.DeepEqual(got, []string{filepath.Join(root, "alias", full), filepath.Join(root, "profile", full)}) {
		t.Fatalf("follow discovery: %v, %v", got, err)
	}
}
