//go:build linux

package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestSkillInstallTraversesSearchOnlyAncestor(t *testing.T) {
	t.Parallel()
	ancestor, err := os.MkdirTemp("/tmp", "backscroll-skill-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chmod(ancestor, 0o700); err != nil {
			t.Error(err)
		}
		makeTreeRemovable(ancestor)
		if err := os.RemoveAll(ancestor); err != nil {
			t.Error(err)
		}
	})
	home := filepath.Join(ancestor, "home")
	configHome := filepath.Join(home, ".config")
	if err := os.MkdirAll(configHome, 0o700); err != nil {
		t.Fatal(err)
	}
	// Model a subtree sandbox: the path can be traversed but the ancestor
	// cannot be opened for reading. The installer must pin it for traversal only.
	if err := os.Chmod(ancestor, 0o100); err != nil {
		t.Fatal(err)
	}
	if dir, err := os.Open(ancestor); err == nil {
		_ = dir.Close()
		t.Skip("test runs with privileges that bypass directory read permissions")
	} else if !errors.Is(err, os.ErrPermission) {
		t.Fatal(err)
	}

	cmd := exec.CommandContext(t.Context(), builtTestBinary(t), "skill", "--install", "--home", home, "--config-home", configHome)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("skill install: %v\n%s", err, out)
	}
	var result struct {
		Changed int    `json:"changed"`
		Receipt string `json:"receipt"`
	}
	if err := json.Unmarshal(out, &result); err != nil || result.Changed != 3 || result.Receipt == "" {
		t.Fatalf("skill install result = %s, decode error = %v", out, err)
	}
	if _, err := os.Stat(result.Receipt); err != nil {
		t.Fatalf("read install receipt: %v", err)
	}
	for _, target := range []string{
		filepath.Join(home, ".claude", "skills", "backscroll"),
		filepath.Join(home, ".agents", "skills", "backscroll"),
		filepath.Join(configHome, "opencode", "skills", "backscroll"),
	} {
		link, err := os.Readlink(target)
		if err != nil || !filepath.IsAbs(link) {
			t.Fatalf("installed link %s = %q, %v", target, link, err)
		}
		if _, err := os.Stat(target); err != nil {
			t.Fatalf("resolve installed link %s: %v", target, err)
		}
	}
}
