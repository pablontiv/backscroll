package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pablontiv/backscroll/internal/compat"
	"github.com/pablontiv/backscroll/internal/config"
	"github.com/pablontiv/backscroll/internal/startuplock"
	"github.com/pablontiv/backscroll/internal/storage"
)

func seedMCPRecovery(t *testing.T, active string) string {
	t.Helper()
	stranded := filepath.Join(t.TempDir(), "stranded.db")
	for path, uuid := range map[string]string{active: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", stranded: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"} {
		createRecoverTestDB(t, path, []storage.IndexedMessage{{
			UUID: uuid, Role: "user", Text: "fixture " + uuid, ContentType: "text", Timestamp: "2026-08-18T00:00:00Z",
		}})
	}
	return stranded
}

func TestServeMutationTransports(t *testing.T) {
	for _, transport := range []string{"http", "stdio"} {
		t.Run(transport, func(t *testing.T) {
			active, cleanup := testEnv(t)
			defer cleanup()
			stranded := seedMCPRecovery(t, active)
			c := newStartupCoordinator()
			svc := newMCPTaskService(t.Context(), c, io.Discard, time.Hour)
			defer svc.close()
			handler := taskServer(c, svc)
			call := func(name, args string) map[string]any {
				t.Helper()
				if transport == "http" {
					return callTaskMCP(t, t.Context(), handler, "tools/call", name, args, "", false, 200)
				}
				var out bytes.Buffer
				root := buildRootCmd(&out, io.Discard)
				root.SetIn(strings.NewReader(mcpFrame("tools/call", name, args) + "\n"))
				if err := executeRoot(t.Context(), root, []string{"serve", "--stdio"}); err != nil {
					t.Fatal(err)
				}
				return decodeMap(t, out.String())
			}
			payload := func(envelope map[string]any) map[string]any {
				t.Helper()
				result := taskResult(t, envelope)
				return result["structuredContent"].(map[string]any)
			}

			got := payload(call("backscroll_annotate", `{"uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","kind":"correction","label":"first"}`))
			if got["annotation_status"] != "completed" || got["uuid"] != "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" {
				t.Fatal(got)
			}
			got = payload(call("backscroll_annotate", `{"path":"/sessions/shared.jsonl","ordinal":0,"kind":"correction","label":"replacement"}`))
			if got["label"] != "replacement" || got["ordinal"] != float64(0) {
				t.Fatal(got)
			}
			for _, args := range []string{
				`{"uuid":"missing","kind":"correction","label":"no"}`,
				`{"uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","ordinal":1,"kind":"correction","label":"no"}`,
			} {
				if result := call("backscroll_annotate", args)["result"].(map[string]any); result["isError"] != true {
					t.Fatal(result)
				}
			}
			func() {
				db, err := storage.Open(active)
				if err != nil {
					t.Fatal(err)
				}
				defer db.Close()
				var label string
				var count int
				if err := db.DB().QueryRow(`SELECT count(*), max(label) FROM annotations`).Scan(&count, &label); err != nil || count != 1 || label != "replacement" {
					t.Fatalf("upsert = %d, %q, %v", count, label, err)
				}
				if _, err := db.DB().Exec(`INSERT INTO messages_fts(messages_fts) VALUES ('delete-all')`); err != nil {
					t.Fatal(err)
				}
			}()
			if got := payload(call("backscroll_rebuild", `{}`)); got["rebuild_status"] != "completed" {
				t.Fatal(got)
			}
			if got := payload(call("backscroll_search", `{"query":"fixture","all_projects":true}`)); got["count"] != float64(1) {
				t.Fatal(got)
			}
			before, err := os.ReadFile(active)
			if err != nil {
				t.Fatal(err)
			}
			preview := payload(call("backscroll_recover", fmt.Sprintf(`{"from":%q,"dry_run":true}`, stranded)))
			if preview["dry_run"] != true || preview["installed"] != false || preview["final_count"] != float64(2) {
				t.Fatal(preview)
			}
			if after, err := os.ReadFile(active); err != nil || !bytes.Equal(before, after) {
				t.Fatalf("dry run changed active database: %v", err)
			}
			applied := payload(call("backscroll_recover", fmt.Sprintf(`{"from":%q}`, stranded)))
			if applied["dry_run"] != false || applied["installed"] != true || applied["final_count"] != preview["final_count"] {
				t.Fatal(applied)
			}
			if _, err := os.Stat(applied["backup_path"].(string)); err != nil {
				t.Fatal(err)
			}
			if got := payload(call("backscroll_search", `{"query":"fixture","all_projects":true}`)); got["count"] != float64(2) {
				t.Fatal(got)
			}
		})
	}
}

func TestMCPMutationValidationBeforeStartup(t *testing.T) {
	_, cleanup := testEnv(t)
	defer cleanup()
	c := newStartupCoordinator()
	c.tryAcquire = func(string) (startupLease, bool, error) {
		t.Fatal("invalid mutation attempted to acquire the startup lease")
		return nil, false, nil
	}
	svc := newMCPTaskService(t.Context(), c, io.Discard, time.Hour)
	defer svc.close()
	handler := taskServer(c, svc)
	for _, tc := range []struct{ tool, args, want string }{
		{"backscroll_annotate", `{"kind":"test","label":"x"}`, "--uuid"},
		{"backscroll_annotate", `{"uuid":"example","kind":"test","label":"x","ordinal":-1}`, "non-negative"},
		{"backscroll_recover", `{"dry_run":true}`, "nonempty server filesystem path"},
		{"backscroll_recover", `{"from":"stranded.db","dry_run":"true"}`, "invalid tool arguments"},
	} {
		result := callTaskMCP(t, t.Context(), handler, "tools/call", tc.tool, tc.args, "", false, 200)["result"].(map[string]any)
		if result["isError"] != true || !strings.Contains(fmt.Sprint(result["content"]), tc.want) {
			t.Errorf("%s %s: %v", tc.tool, tc.args, result)
		}
	}
}

func TestMCPMutationContentionAndPostInstallSync(t *testing.T) {
	active, cleanup := testEnv(t)
	defer cleanup()
	stranded := seedMCPRecovery(t, active)
	c := newStartupCoordinator()
	c.mutationWait = 75 * time.Millisecond
	prepareCalls, syncCalls := 0, 0
	// Recovery must not open the ordinary compatible index before executing.
	c.prepareIndex = func(context.Context, *config.Config, indexCommandClass) (*storage.Database, *compat.Diagnostic, error) {
		prepareCalls++
		return nil, nil, fmt.Errorf("unexpected index preparation")
	}
	open := c.syncService.open
	c.syncService.open = func(ctx context.Context, path string) (*storage.Database, error) {
		syncCalls++
		lease, acquired, err := startuplock.TryAcquire(active)
		if acquired {
			_ = lease.Release()
		}
		if acquired || err != nil {
			t.Fatalf("sync ran without the remediation lease: acquired=%v err=%v", acquired, err)
		}
		db, err := open(ctx, path)
		if err != nil {
			return db, err
		}
		var count int
		if err := db.DB().QueryRowContext(ctx, `SELECT count(*) FROM search_items WHERE uuid='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'`).Scan(&count); err != nil || count != 1 {
			_ = db.Close()
			t.Fatalf("post-install sync did not see replacement: count=%d err=%v", count, err)
		}
		_ = db.Close()
		return nil, fmt.Errorf("injected post-install sync failure")
	}
	svc := newMCPTaskService(t.Context(), c, io.Discard, time.Hour)
	defer svc.close()
	handler := taskServer(c, svc)
	lease, acquired, err := startuplock.TryAcquire(active)
	if err != nil || !acquired {
		t.Fatalf("hold startup lease: %v, %v", acquired, err)
	}
	defer lease.Release()
	recoverArgs := fmt.Sprintf(`{"from":%q,"dry_run":true}`, stranded)
	// No prepare or sync callback may run while another owner holds the lease.
	for _, tc := range []struct {
		name, args string
		negotiate  bool
	}{
		{"backscroll_annotate", `{"uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","kind":"test","label":"blocked"}`, false},
		{"backscroll_rebuild", `{}`, false},
		{"backscroll_rebuild", `{}`, true},
		{"backscroll_recover", recoverArgs, false},
	} {
		result := callTaskMCP(t, t.Context(), handler, "tools/call", tc.name, tc.args, "", tc.negotiate, 200)["result"].(map[string]any)
		if result["isError"] != true || !strings.Contains(fmt.Sprint(result["content"]), "sync_in_progress") {
			t.Fatal(result)
		}
	}
	if err := lease.Release(); err != nil {
		t.Fatal(err)
	}
	taskResult(t, callTaskMCP(t, t.Context(), handler, "tools/call", "backscroll_recover", recoverArgs, "", false, 200))
	if syncCalls != 0 || prepareCalls != 0 {
		t.Fatal("preview attempted startup sync or preparation")
	}
	result := callTaskMCP(t, t.Context(), handler, "tools/call", "backscroll_recover", fmt.Sprintf(`{"from":%q}`, stranded), "", false, 200)["result"].(map[string]any)
	if result["isError"] != true || !strings.Contains(fmt.Sprint(result["content"]), "injected post-install sync failure") ||
		result["structuredContent"].(map[string]any)["installed"] != true {
		t.Fatal(result)
	}
	if syncCalls != 1 || prepareCalls != 0 {
		t.Fatalf("apply ran %d prepares and %d syncs, want only one post-install sync", prepareCalls, syncCalls)
	}
	after, acquired, err := startuplock.TryAcquire(active)
	if err != nil || !acquired {
		t.Fatalf("recovery leaked startup lease: %v, %v", acquired, err)
	}
	_ = after.Release()
}
