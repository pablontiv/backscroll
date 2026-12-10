package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"sync"
	"time"

	"github.com/pablontiv/backscroll/internal/compat"
	"github.com/pablontiv/backscroll/internal/config"
	"github.com/pablontiv/backscroll/internal/input_config"
	"github.com/pablontiv/backscroll/internal/mcp"
	"github.com/pablontiv/backscroll/internal/storage"
)

const (
	defaultTaskTTL  = time.Hour
	inlineTaskLimit = 30 * time.Second
)

var errTaskCancelled = errors.New("task cancelled by client")

type indexJob string

const (
	syncJob    indexJob = "sync"
	rebuildJob indexJob = "rebuild"
)

const rebuildRunning = "running"

func taskJob(task storage.SyncTask) indexJob {
	if task.Progress.Job == string(rebuildJob) {
		return rebuildJob
	}
	return syncJob
}

type mcpTaskService struct {
	coordinator *startupCoordinator
	progress    io.Writer
	rebuild     *rebuildRunner
	ttl         time.Duration
	ctx         context.Context
	stop        context.CancelFunc
	launch      sync.Mutex // protects publication versus server shutdown (not sync ownership)
	workers     sync.WaitGroup
}

func newMCPTaskService(ctx context.Context, c *startupCoordinator, progress io.Writer, ttl time.Duration) *mcpTaskService {
	ctx, stop := context.WithCancel(ctx)
	return &mcpTaskService{coordinator: c, progress: progress, rebuild: newRebuildRunner(nil), ttl: ttl, ctx: ctx, stop: stop}
}

func (s *mcpTaskService) close() {
	s.launch.Lock()
	s.stop()
	s.launch.Unlock()
	s.workers.Wait()
}

func syncPayload(files int) map[string]any {
	return map[string]any{"sync_status": "completed", "files_indexed": files}
}

func (s *mcpTaskService) Sync(ctx context.Context) (map[string]any, error) {
	return s.runInline(ctx, syncJob)
}

func (s *mcpTaskService) rebuildTool() mcp.TaskTool {
	return mcp.TaskTool{
		Name: "backscroll_rebuild", Description: "Rebuild the FTS indexes and derived data. Negotiate Tasks for a durable handle, or run a bounded inline rebuild.",
		Inline: func(ctx context.Context) (map[string]any, error) { return s.runInline(ctx, rebuildJob) },
		Start:  func(ctx context.Context) (mcp.Task, error) { return s.start(ctx, rebuildJob) },
	}
}

func (s *mcpTaskService) runInline(ctx context.Context, job indexJob) (_ map[string]any, retErr error) {
	ctx, cancel := context.WithTimeout(ctx, inlineTaskLimit)
	defer cancel()
	files := 0
	ctx = withSyncProgress(ctx, func(phase string, count int) error {
		if phase == "commit" {
			files = count
		}
		return nil
	})
	result := s.coordinator.defaultStartupPolicy(ctx, s.progress, startupMutation)
	defer func() { retErr = result.release(retErr) }()
	if result.Failure != nil {
		return nil, result.Failure
	}
	return s.runPrepared(ctx, result.Config, job, files)
}

func (s *mcpTaskService) runPrepared(ctx context.Context, cfg *config.Config, job indexJob, files int) (map[string]any, error) {
	payload := syncPayload(files)
	if job == rebuildJob {
		if err := s.rebuild.runRebuild(ctx, io.Discard, s.progress, cfg); err != nil {
			return nil, err
		}
		payload["rebuild_status"] = "completed"
	}
	return payload, nil
}

func (s *mcpTaskService) Start(ctx context.Context) (mcp.Task, error) {
	return s.start(ctx, syncJob)
}

func (s *mcpTaskService) start(ctx context.Context, job indexJob) (mcp.Task, error) {
	checked := s.coordinator.preflight(ctx)
	if checked.Failure != nil {
		return mcp.Task{}, checked.Failure
	}
	cfg := checked.Config

	// A competing owner may have the lock but not yet have published its
	// handle. Retry the lock/committed read pair until it publishes or releases.
	wait, stop := context.WithTimeout(ctx, s.coordinator.mutationWait)
	defer stop()
	for wait.Err() == nil {
		lease, acquired, err := s.coordinator.tryAcquire(cfg.DatabasePath)
		if err != nil {
			return mcp.Task{}, err
		}
		if acquired {
			return s.publish(ctx, checked, lease, job)
		}
		// A busy remediation owner may be replacing the database. An
		// unreadable snapshot is not evidence that we own the lease.
		task, err := readSyncTask(wait, cfg.DatabasePath, "")
		if err == nil && task.Status == "working" && taskJob(task) == job && time.Now().Before(task.ExpiresAt) {
			return wireTask(task), nil
		}
		select {
		case <-wait.Done():
		case <-time.After(startupLockRetry):
		}
	}
	return mcp.Task{}, syncInProgressFailure("startup sync remains active; retry the request", wait.Err())
}

func (s *mcpTaskService) publish(ctx context.Context, checked startupResult, lease startupLease, job indexJob) (_ mcp.Task, retErr error) {
	db, err := s.openOwned(ctx, checked.Config)
	transferred := false
	defer func() {
		if !transferred {
			retErr = errors.Join(closeIndexDB(db, retErr), lease.Release())
		}
	}()
	if err != nil {
		return mcp.Task{}, err
	}
	if err := reconcileSyncTasks(ctx, db); err != nil {
		return mcp.Task{}, err
	}

	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return mcp.Task{}, err
	}
	s.launch.Lock()
	defer s.launch.Unlock()
	if err := s.ctx.Err(); err != nil {
		return mcp.Task{}, err
	}
	var jobName string // Keep the original progress format for sync jobs.
	if job == rebuildJob {
		jobName = string(job)
	}
	task, err := db.CreateMCPTask(ctx, hex.EncodeToString(id[:]), time.Now(), s.ttl, jobName)
	if err != nil {
		return mcp.Task{}, err
	}
	// The same lease covers publication, index work and terminal persistence.
	// Do not carry request cancellation (or request metadata) into the worker.
	transferred = true
	s.workers.Go(func() {
		defer func() {
			if err := errors.Join(db.Close(), lease.Release()); err != nil {
				_, _ = fmt.Fprintf(s.progress, "warning: %s task %s cleanup: %v\n", job, task.ID, err)
			}
		}()
		s.run(task, db, checked, job)
	})
	return wireTask(task), nil
}

func (s *mcpTaskService) openOwned(ctx context.Context, cfg *config.Config) (*storage.Database, error) {
	db, diag, err := s.coordinator.prepareIndex(ctx, cfg, indexMutation)
	if diag != nil {
		return db, indexDiagnosticError{diagnostic: *diag, cause: err}
	}
	return db, err
}

func reconcileSyncTasks(ctx context.Context, db *storage.Database) error {
	task, err := db.LookupSyncTask(ctx, "")
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if task.Status == "working" {
		// Only the OS lock owner can do this: a live worker always retains it.
		job := string(taskJob(task))
		if err := db.FinishSyncTask(ctx, task.ID, "failed", nil, taskError(job+"_interrupted", job+" owner exited before finalizing the task")); err != nil {
			return err
		}
	}
	return db.PruneSyncTasks(ctx, time.Now())
}

func (s *mcpTaskService) run(task storage.SyncTask, db *storage.Database, checked startupResult, job indexJob) {
	ctx, expire := context.WithDeadline(s.ctx, task.ExpiresAt)
	defer expire()
	jobCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	checkSignal := func() {
		requested, err := db.SyncTaskCancelRequested(task.ID)
		if err != nil {
			cancel(err)
		} else if requested {
			cancel(errTaskCancelled)
		}
	}
	// The watcher can interrupt a busy SQLite transaction without contending
	// for its writer lock. Join it before finalizing/releasing ownership.
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(25 * time.Millisecond)
		defer ticker.Stop()
		for jobCtx.Err() == nil {
			checkSignal()
			select {
			case <-jobCtx.Done():
				return
			case <-ticker.C:
			}
		}
	}()

	ctx = context.WithValue(jobCtx, inputSnapshotKey{}, checked.inputs)
	phase, progress, last := task.Phase, task.Progress, time.Now()
	ctx = withSyncProgress(ctx, func(next string, count int) error {
		if next == phase && time.Since(last) < 250*time.Millisecond {
			return nil
		}
		phase, progress.Files, last = next, count, time.Now()
		return db.UpdateMCPTaskProgress(jobCtx, task.ID, phase, progress)
	})
	checkSignal()
	err := s.coordinator.syncService.sync(ctx, checked.Config, s.progress, startupPhaseTiming{})
	if err == nil && job == rebuildJob {
		progress.Stage = rebuildRunning
		err = db.UpdateMCPTaskProgress(jobCtx, task.ID, phase, progress)
	}
	var payload map[string]any
	if err == nil {
		payload, err = s.runPrepared(ctx, checked.Config, job, progress.Files)
	}
	cause := context.Cause(ctx)
	cancel(nil)
	<-done

	status := "failed"
	var result, failure []byte
	switch {
	case err == nil: // Late cancellation cannot undo a completed operation.
		status = "completed"
		result, _ = json.Marshal(payload)
	case errors.Is(cause, errTaskCancelled):
		status, failure = "cancelled", taskError("cancelled", cause.Error())
	case s.ctx.Err() != nil:
		failure = taskError(string(job)+"_interrupted", "server shut down during "+string(job))
	case errors.Is(cause, context.DeadlineExceeded):
		failure = taskError(string(job)+"_expired", "task expired during "+string(job))
	default:
		failure = taskError(string(job)+"_failed", errors.Join(err, cause).Error())
	}
	finish, stop := context.WithTimeout(context.Background(), defaultStartupMutationWait)
	defer stop()
	if err := db.FinishSyncTask(finish, task.ID, status, result, failure); err != nil {
		_, _ = fmt.Fprintf(s.progress, "warning: finalize %s task %s: %v\n", job, task.ID, err)
	}
}

func taskError(code, message string) []byte {
	data, _ := json.Marshal(map[string]string{"code": code, "message": message})
	return data
}

func wireTask(t storage.SyncTask) mcp.Task {
	phase := t.Phase
	if taskJob(t) == rebuildJob {
		if t.Progress.Stage == rebuildRunning {
			phase = rebuildRunning
		}
		phase = "rebuild_" + phase
	}
	progress := json.RawMessage(fmt.Sprintf(`{"files":%d}`, t.Progress.Files))
	return mcp.Task{ID: t.ID, Status: t.Status, Phase: phase, Progress: progress, Result: t.Result, Error: t.Error, ExpiresAt: t.ExpiresAt}
}

func (s *mcpTaskService) Get(ctx context.Context, id string, cancel bool) (_ mcp.Task, retErr error) {
	// Loading just the config allows polling even if inputs have been removed
	// or an active manifest has since become invalid.
	inputsDir, err := input_config.InputsDir()
	if err != nil {
		return mcp.Task{}, err
	}
	cfg, err := config.LoadValidated(inputsDir)
	if err != nil {
		return mcp.Task{}, err
	}
	db, err := storage.OpenReadOnlyContext(ctx, cfg.DatabasePath)
	if err != nil {
		return mcp.Task{}, taskLookupError(err)
	}
	defer func() { retErr = closeIndexDB(db, retErr) }()
	task, err := db.LookupSyncTask(ctx, id)
	if err != nil {
		return mcp.Task{}, taskLookupError(err)
	}
	expired := !time.Now().Before(task.ExpiresAt)
	if !expired && task.Status != "working" {
		return wireTask(task), nil
	}

	lease, acquired, err := s.coordinator.tryAcquire(cfg.DatabasePath)
	if err != nil {
		return mcp.Task{}, err
	}
	signalled := false
	if acquired {
		defer func() { retErr = errors.Join(retErr, lease.Release()) }()
		writable, err := s.openOwned(ctx, cfg)
		if writable != nil {
			defer func() { retErr = closeIndexDB(writable, retErr) }()
		}
		if err != nil {
			return mcp.Task{}, err
		}
		if err := reconcileSyncTasks(ctx, writable); err != nil {
			return mcp.Task{}, err
		}
	} else if cancel && !expired {
		if err := db.SignalSyncTaskCancel(task.ID); err != nil {
			return mcp.Task{}, err
		}
		signalled = true
	}
	// Refresh so an overlapping worker completion is visible, and enforce
	// expiry even if another owner currently prevents lazy pruning.
	task, err = db.LookupSyncTask(ctx, id)
	if signalled && (errors.Is(err, sql.ErrNoRows) || (err == nil && task.Status != "working")) {
		// The cancellation request may have raced finalization and pruning.
		// No owner can need a signal for a terminal or missing task.
		if cleanupErr := db.RemoveSyncTaskSignal(id); cleanupErr != nil {
			_, _ = fmt.Fprintf(s.progress, "warning: clean sync task signal %s: %v\n", id, cleanupErr)
		}
	}
	if err != nil {
		return mcp.Task{}, taskLookupError(err)
	}
	if !time.Now().Before(task.ExpiresAt) {
		return mcp.Task{}, mcp.ErrTaskNotFound
	}
	return wireTask(task), nil
}

func readSyncTask(ctx context.Context, path, id string) (_ storage.SyncTask, retErr error) {
	db, err := storage.OpenReadOnlyContext(ctx, path)
	if err != nil {
		return storage.SyncTask{}, taskLookupError(err)
	}
	defer func() { retErr = closeIndexDB(db, retErr) }()
	task, err := db.LookupSyncTask(ctx, id)
	return task, taskLookupError(err)
}

func taskLookupError(err error) error {
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, sql.ErrNoRows) {
		return mcp.ErrTaskNotFound
	}
	return err
}

type mcpSnapshotContextKey struct{}

const syncCancelled compat.Code = "sync_cancelled"

func mcpSyncWasCancelled(ctx context.Context, path string) bool {
	if ctx.Value(mcpSnapshotContextKey{}) != true {
		return false
	}
	task, err := readSyncTask(ctx, path, "")
	return err == nil && taskJob(task) == syncJob && task.Status == "cancelled" && time.Now().Before(task.ExpiresAt)
}
