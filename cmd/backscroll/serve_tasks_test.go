package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pablontiv/backscroll/internal/mcp"
	"github.com/pablontiv/backscroll/internal/startuplock"
	"github.com/pablontiv/backscroll/internal/storage"
)

func callTaskMCP(t *testing.T, ctx context.Context, handler http.Handler, method, name, args, id string, negotiate bool, status int) map[string]any {
	t.Helper()
	req := mcpHTTPRequest(t, ctx, "http://localhost/mcp", method, name, args)
	frame := mcpFrame(method, name, args)
	if negotiate {
		frame = strings.Replace(frame, `"io.modelcontextprotocol/clientCapabilities":{}`, `"io.modelcontextprotocol/clientCapabilities":{"extensions":{"io.modelcontextprotocol/tasks":{}}}`, 1)
	}
	if id != "" {
		frame = strings.TrimSuffix(frame, "}}") + fmt.Sprintf(`,"taskId":%q}}`, id)
	}
	req.Body = io.NopCloser(strings.NewReader(frame))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != status {
		t.Fatalf("%s: HTTP %d: %s", frame, w.Code, w.Body.String())
	}
	return decodeMap(t, w.Body.String())
}

func taskServer(c *startupCoordinator, svc *mcpTaskService) http.Handler {
	return mcp.NewWithTasks("dev", mcpCatalog(c.defaultStartupPolicy, io.Discard, c.syncService), svc, svc.rebuildTool()).HTTP("")
}

func taskResult(t *testing.T, envelope map[string]any) map[string]any {
	t.Helper()
	result, ok := envelope["result"].(map[string]any)
	if !ok || result["isError"] == true {
		t.Fatalf("unexpected response: %v", envelope)
	}
	return result
}

func waitForTask(t *testing.T, handler http.Handler, id string) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for ctx.Err() == nil {
		result := taskResult(t, callTaskMCP(t, ctx, handler, "tasks/get", "", "", id, true, 200))
		if result["status"] != "working" {
			return result
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("task did not reach a terminal state")
	return nil
}

func TestMCPTaskCancellationLifecycle(t *testing.T) {
	dbPath, cleanup := testEnv(t)
	defer cleanup()
	root := t.TempDir()
	writeInputManifest(t, "", "claude", root, []string{"**/*.jsonl"}, nil)
	fixture := func(dir, uuid, term string) string {
		path := filepath.Join(root, dir, uuid+".jsonl")
		writeFile(t, path, fmt.Sprintf(`{"uuid":%q,"sessionId":%q,"cwd":"/work/demo","timestamp":"2026-01-12T12:00:00Z","type":"user","message":{"role":"user","content":%q}}`+"\n", uuid, uuid, term))
		return path
	}
	fixture("base", "seed", "baselineamber")
	worker := newStartupCoordinator()
	workerService := newMCPTaskService(t.Context(), worker, io.Discard, time.Hour)
	defer workerService.close()
	workerHTTP := taskServer(worker, workerService)
	peer := newStartupCoordinator()
	peerService := newMCPTaskService(t.Context(), peer, io.Discard, time.Hour)
	defer peerService.close()
	peerHTTP := taskServer(peer, peerService)

	inline := taskResult(t, callTaskMCP(t, t.Context(), workerHTTP, "tools/call", "backscroll_sync", `{}`, "", false, 200))
	if inline["resultType"] != "complete" || inline["structuredContent"].(map[string]any)["files_indexed"] != float64(1) {
		t.Fatal(inline)
	}
	if _, err := readSyncTask(t.Context(), dbPath, ""); !errors.Is(err, mcp.ErrTaskNotFound) {
		t.Fatalf("inline sync created a task: %v", err)
	}

	added := fixture("additional", "new", "neworchid")
	var mode atomic.Int32
	mode.Store(1)
	writerHeld := make(chan struct{})
	worker.syncService.syncFiles = func(ctx context.Context, db *storage.Database, files []storage.IndexedFile) error {
		switch mode.Load() {
		case 1:
			// Hold a real SQLite writer transaction open to verify cancel never
			// waits for a SQLite write lock. Scope the fixture by its exact path.
			tx, err := db.DB().BeginTx(context.WithoutCancel(ctx), nil)
			if err != nil {
				return err
			}
			defer tx.Rollback()
			if _, err := tx.ExecContext(ctx, "INSERT INTO indexed_files(path, hash) VALUES(?, 'unfinished')", added); err != nil {
				return err
			}
			close(writerHeld)
			<-ctx.Done()
			return ctx.Err()
		case 2:
			return errors.New("test sync write failure")
		default:
			return db.SyncFilesContext(ctx, files)
		}
	}

	start := func(ctx context.Context) string {
		handle := taskResult(t, callTaskMCP(t, ctx, workerHTTP, "tools/call", "backscroll_sync", `{"async_only":true}`, "", true, 200))
		if handle["resultType"] != "task" || handle["status"] != "working" || handle["pollIntervalMs"] != float64(2000) {
			t.Fatal(handle)
		}
		return handle["taskId"].(string)
	}
	reqCtx, disconnect := context.WithCancel(t.Context())
	id := start(reqCtx)
	disconnect()
	select {
	case <-writerHeld:
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not survive request cancellation")
	}
	attached := taskResult(t, callTaskMCP(t, t.Context(), peerHTTP, "tools/call", "backscroll_sync", `{}`, "", true, 200))
	if attached["taskId"] != id {
		t.Fatalf("did not deduplicate: %v", attached)
	}
	working := taskResult(t, callTaskMCP(t, t.Context(), peerHTTP, "tasks/get", "", "", id, true, 200))
	if working["status"] != "working" || working["phase"] != "commit" || working["progress"].(map[string]any)["files"] != float64(1) {
		t.Fatal(working)
	}
	search := func(term string) map[string]any {
		result := taskResult(t, callTaskMCP(t, t.Context(), peerHTTP, "tools/call", "backscroll_search", fmt.Sprintf(`{"query":%q,"all_projects":true}`, term), "", false, 200))
		return result["structuredContent"].(map[string]any)
	}
	if got := search("baselineamber"); got["count"] != float64(1) || got["sync_status"] != "sync_in_progress" || got["snapshot_read"] != true {
		t.Fatal(got)
	}
	if got := search("neworchid"); got["count"] != float64(0) {
		t.Fatal(got)
	}
	cancelCtx, stop := context.WithTimeout(t.Context(), 2*time.Second)
	defer stop()
	callTaskMCP(t, cancelCtx, peerHTTP, "tasks/cancel", "", "", id, true, 200)
	cancelled := waitForTask(t, peerHTTP, id)
	if cancelled["status"] != "cancelled" || cancelled["error"].(map[string]any)["code"] != "cancelled" || cancelled["result"] != nil {
		t.Fatal(cancelled)
	}
	wireCancel := taskResult(t, callTaskMCP(t, t.Context(), peerHTTP, "tasks/cancel", "", "", id, true, 200))
	if !reflect.DeepEqual(wireCancel, cancelled) {
		t.Fatal(wireCancel)
	}
	if got := search("neworchid"); got["count"] != float64(0) || got["sync_status"] != "sync_cancelled" {
		t.Fatal(got)
	}
	db, err := storage.OpenReadOnly(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	var persisted int
	err = db.DB().QueryRow("SELECT count(*) FROM indexed_files WHERE path=?", added).Scan(&persisted)
	_ = db.Close()
	if err != nil || persisted != 0 {
		t.Fatalf("cancelled transaction persisted new file: %d, %v", persisted, err)
	}

	mode.Store(2)
	failed := waitForTask(t, peerHTTP, start(t.Context()))
	if failed["status"] != "failed" || failed["error"].(map[string]any)["code"] != "sync_failed" {
		t.Fatal(failed)
	}
	mode.Store(0)
	completedID := start(t.Context())
	completed := waitForTask(t, peerHTTP, completedID)
	if completed["status"] != "completed" || completed["result"].(map[string]any)["files_indexed"] != float64(1) {
		t.Fatal(completed)
	}
	workerService.close()
	restarted := newMCPTaskService(t.Context(), newStartupCoordinator(), io.Discard, time.Hour)
	defer restarted.close()
	reloaded := taskResult(t, callTaskMCP(t, t.Context(), taskServer(restarted.coordinator, restarted), "tasks/cancel", "", "", completedID, true, 200))
	if !reflect.DeepEqual(reloaded, completed) {
		t.Fatalf("restart changed result: %v vs %v", reloaded, completed)
	}
	if got := search("neworchid"); got["count"] != float64(1) || got["snapshot_read"] != false {
		t.Fatal(got)
	}
}

func TestMCPTaskOrphanAndExpiry(t *testing.T) {
	path, cleanup := testEnv(t)
	defer cleanup()
	ctx := t.Context()
	db, err := storage.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	lease, acquired, err := startuplock.TryAcquire(path)
	if err != nil || !acquired {
		t.Fatalf("lease: %v, %v", acquired, err)
	}
	defer lease.Release()
	expired := strings.Repeat("a", 32)
	if _, err := db.CreateSyncTask(ctx, expired, time.Now().Add(-time.Hour), time.Second); err != nil {
		t.Fatal(err)
	}
	if err := db.FinishSyncTask(ctx, expired, "completed", []byte(`{"files_indexed":0}`), nil); err != nil {
		t.Fatal(err)
	}
	orphan := strings.Repeat("b", 32)
	if _, err := db.CreateSyncTask(ctx, orphan, time.Now(), defaultTaskTTL); err != nil {
		t.Fatal(err)
	}
	c := newStartupCoordinator()
	svc := newMCPTaskService(ctx, c, io.Discard, time.Second)
	defer svc.close()
	if task, err := svc.Get(ctx, orphan, false); err != nil || task.Status != "working" {
		t.Fatalf("live owner mistaken for orphan: %v, %v", task, err)
	}
	if _, err := svc.Get(ctx, expired, true); !errors.Is(err, mcp.ErrTaskNotFound) {
		t.Fatalf("expired handle while owner busy: %v", err)
	}
	if err := lease.Release(); err != nil {
		t.Fatal(err)
	}
	failed, err := svc.Get(ctx, orphan, false)
	if err != nil || failed.Status != "failed" || !strings.Contains(string(failed.Error), `"code":"sync_interrupted"`) {
		t.Fatalf("orphan: %v, %v", failed, err)
	}
	if _, err := db.LookupSyncTask(ctx, expired); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expired task was not pruned: %v", err)
	}
}
