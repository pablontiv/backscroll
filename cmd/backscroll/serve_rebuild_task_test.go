package main

import (
	"context"
	"fmt"
	"io"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pablontiv/backscroll/internal/storage"
)

func TestMCPRebuildTaskLifecycle(t *testing.T) {
	path, cleanup := testEnv(t)
	defer cleanup()
	root := t.TempDir()
	writeInputManifest(t, "", "claude", root, []string{"*.jsonl"}, nil)
	writeFile(t, filepath.Join(root, "session.jsonl"), `{"uuid":"task-seed","sessionId":"task","cwd":"/work/demo","timestamp":"2026-08-18T00:00:00Z","type":"user","message":{"role":"user","content":"rebuild task seed"}}`+"\n")
	worker := newStartupCoordinator()
	svc := newMCPTaskService(t.Context(), worker, io.Discard, time.Hour)
	defer svc.close()
	enteredRebuild := make(chan struct{})
	var block atomic.Bool
	block.Store(true)
	svc.rebuild = newRebuildRunner(&rebuildDependencies{
		rebuildFTSContext: func(db *storage.Database, ctx context.Context) error {
			if block.Load() {
				close(enteredRebuild)
				<-ctx.Done()
				return ctx.Err()
			}
			return db.RebuildFTSContext(ctx)
		},
	})
	workerHTTP := taskServer(worker, svc)
	peer := newStartupCoordinator()
	peer.mutationWait = 75 * time.Millisecond
	peerService := newMCPTaskService(t.Context(), peer, io.Discard, time.Hour)
	defer peerService.close()
	peerHTTP := taskServer(peer, peerService)

	for _, tc := range []struct {
		args      string
		negotiate bool
		want      string
	}{
		{`{"async_only":true}`, false, "unsupported_capability"},
		{`{"async_only":null}`, true, "optional boolean"},
		{`{"async_only":true,"async_only":false}`, true, "duplicate member"},
	} {
		envelope := callTaskMCP(t, t.Context(), workerHTTP, "tools/call", "backscroll_rebuild", tc.args, "", tc.negotiate, 400)
		if !strings.Contains(fmt.Sprint(envelope["error"]), tc.want) {
			t.Fatal(envelope)
		}
	}
	start := func(ctx context.Context) string {
		t.Helper()
		handle := taskResult(t, callTaskMCP(t, ctx, workerHTTP, "tools/call", "backscroll_rebuild", `{"async_only":true}`, "", true, 200))
		if handle["resultType"] != "task" || handle["status"] != "working" {
			t.Fatal(handle)
		}
		return handle["taskId"].(string)
	}
	request, disconnect := context.WithCancel(t.Context())
	id := start(request)
	disconnect()
	select {
	case <-enteredRebuild:
	case <-time.After(5 * time.Second):
		t.Fatal("rebuild did not survive request cancellation")
	}
	attached := taskResult(t, callTaskMCP(t, t.Context(), peerHTTP, "tools/call", "backscroll_rebuild", `{}`, "", true, 200))
	if attached["taskId"] != id {
		t.Fatal(attached)
	}
	working := taskResult(t, callTaskMCP(t, t.Context(), peerHTTP, "tasks/get", "", "", id, true, 200))
	if working["status"] != "working" || working["phase"] != "rebuild_running" || !reflect.DeepEqual(working["progress"], map[string]any{"files": float64(1)}) {
		t.Fatal(working)
	}
	// Another process can recover the job kind and stage from a V22 row,
	// without writing a wire-only phase into the constrained phase column.
	stored, err := readSyncTask(t.Context(), path, id)
	if err != nil || stored.Phase != "commit" || stored.Progress.Job != "rebuild" || stored.Progress.Stage != "running" {
		t.Fatalf("unexpected rebuild journal entry: %+v, %v", stored, err)
	}
	for _, tool := range []string{"backscroll_sync", "backscroll_annotate"} {
		args := `{}`
		if tool == "backscroll_annotate" {
			args = `{"uuid":"missing","kind":"test","label":"blocked"}`
		}
		envelope := callTaskMCP(t, t.Context(), peerHTTP, "tools/call", tool, args, "", true, 200)
		result := envelope["result"].(map[string]any)
		if result["isError"] != true || !strings.Contains(fmt.Sprint(result["content"]), "sync_in_progress") {
			t.Fatal(envelope)
		}
	}
	callTaskMCP(t, t.Context(), peerHTTP, "tasks/cancel", "", "", id, true, 200)
	cancelled := waitForTask(t, peerHTTP, id)
	if cancelled["status"] != "cancelled" || cancelled["error"].(map[string]any)["code"] != "cancelled" {
		t.Fatal(cancelled)
	}
	status := taskResult(t, callTaskMCP(t, t.Context(), peerHTTP, "tools/call", "backscroll_status", `{}`, "", false, 200))
	if status["structuredContent"].(map[string]any)["sync_status"] == "sync_cancelled" {
		t.Fatal("cancelling rebuild suppressed sync on a query")
	}
	block.Store(false)
	completeID := start(t.Context())
	completed := waitForTask(t, peerHTTP, completeID)
	if completed["status"] != "completed" || completed["result"].(map[string]any)["rebuild_status"] != "completed" {
		t.Fatal(completed)
	}
	svc.close()
	restarted := newMCPTaskService(t.Context(), peer, io.Discard, time.Hour)
	defer restarted.close()
	reloaded := taskResult(t, callTaskMCP(t, t.Context(), taskServer(peer, restarted), "tasks/get", "", "", completeID, true, 200))
	if !reflect.DeepEqual(reloaded, completed) {
		t.Fatalf("restart changed rebuild result: %v vs %v", reloaded, completed)
	}
}
