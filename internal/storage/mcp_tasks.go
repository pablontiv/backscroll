package storage

import (
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"time"
)

const syncTaskColumns = `task_id, status, phase, progress_json, result_json, error_json, expires_at`

// SyncTask is the durable state of an MCP index maintenance job.
type SyncTask struct {
	ID, Status, Phase string
	Progress          MCPTaskProgress
	Result, Error     json.RawMessage
	ExpiresAt         time.Time
}

// MCPTaskProgress keeps job metadata alongside the file count without changing
// V22's phase constraint. Legacy sync rows contain only the file count.
type MCPTaskProgress struct {
	Files int    `json:"files"`
	Job   string `json:"job,omitempty"`
	Stage string `json:"stage,omitempty"`
}

// LookupSyncTask reads committed task state without acquiring a write lock.
// An empty id selects the latest task. A pre-Tasks schema has no tasks.
func (d *Database) LookupSyncTask(ctx context.Context, id string) (SyncTask, error) {
	var exists bool
	if err := d.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='mcp_tasks')`).Scan(&exists); err != nil {
		return SyncTask{}, err
	}
	if !exists {
		return SyncTask{}, sql.ErrNoRows
	}
	if id == "" {
		return scanSyncTask(d.db.QueryRowContext(ctx, `SELECT `+syncTaskColumns+` FROM mcp_tasks ORDER BY rowid DESC LIMIT 1`))
	}
	return scanSyncTask(d.db.QueryRowContext(ctx, `SELECT `+syncTaskColumns+` FROM mcp_tasks WHERE task_id=?`, id))
}

func scanSyncTask(row *sql.Row) (SyncTask, error) {
	var t SyncTask
	var progress string
	var result, taskErr sql.NullString
	var expiry int64
	if err := row.Scan(&t.ID, &t.Status, &t.Phase, &progress, &result, &taskErr, &expiry); err != nil {
		return SyncTask{}, err
	}
	if err := json.Unmarshal([]byte(progress), &t.Progress); err != nil {
		return SyncTask{}, fmt.Errorf("decode MCP task progress: %w", err)
	}
	t.Result, t.Error = json.RawMessage(result.String), json.RawMessage(taskErr.String)
	t.ExpiresAt = time.UnixMilli(expiry).UTC()
	return t, nil
}

// CreateSyncTask publishes a working task. The caller holds the startup lease.
func (d *Database) CreateSyncTask(ctx context.Context, id string, now time.Time, ttl time.Duration) (SyncTask, error) {
	return d.CreateMCPTask(ctx, id, now, ttl, "")
}

// CreateMCPTask publishes a working task under the startup lease.
func (d *Database) CreateMCPTask(ctx context.Context, id string, now time.Time, ttl time.Duration, job string) (SyncTask, error) {
	t := SyncTask{ID: id, Status: "working", Phase: "discovery", Progress: MCPTaskProgress{Job: job},
		ExpiresAt: time.UnixMilli(now.UnixMilli() + ttl.Milliseconds()).UTC()}
	progress, err := json.Marshal(t.Progress)
	if err != nil {
		return SyncTask{}, err
	}
	_, err = d.db.ExecContext(ctx, `INSERT INTO mcp_tasks (task_id,status,phase,progress_json,created_at,updated_at,expires_at)
		VALUES (?, 'working', ?, ?, ?, ?, ?)`, id, t.Phase, string(progress), now.UnixMilli(), now.UnixMilli(), t.ExpiresAt.UnixMilli())
	return t, err
}

// UpdateMCPTaskProgress checkpoints one V22 phase and its progress metadata.
func (d *Database) UpdateMCPTaskProgress(ctx context.Context, id, phase string, progress MCPTaskProgress) error {
	data, err := json.Marshal(progress)
	if err != nil {
		return err
	}
	_, err = d.db.ExecContext(ctx, `UPDATE mcp_tasks SET phase=?, progress_json=?, updated_at=? WHERE task_id=? AND status='working'`,
		phase, string(data), time.Now().UnixMilli(), id)
	return err
}

// FinishSyncTask records an immutable outcome. Only the startup lease owner may finish a task.
func (d *Database) FinishSyncTask(ctx context.Context, id, status string, result, taskErr []byte) error {
	_, err := d.db.ExecContext(ctx, `UPDATE mcp_tasks SET status=?, result_json=NULLIF(?,''), error_json=NULLIF(?,''), updated_at=?
		WHERE task_id=? AND status='working'`, status, string(result), string(taskErr), time.Now().UnixMilli(), id)
	return err
}

// PruneSyncTasks removes expired terminal tasks and their cancellation signals.
// Working tasks must be finalized or reconciled first, under the startup lease.
func (d *Database) PruneSyncTasks(ctx context.Context, now time.Time) error {
	rows, err := d.db.QueryContext(ctx, `SELECT task_id FROM mcp_tasks WHERE expires_at<=? AND status!='working'`, now.UnixMilli())
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, id := range ids {
		if err := d.RemoveSyncTaskSignal(id); err != nil {
			return err
		}
	}
	if len(ids) == 0 {
		return nil
	}
	_, err = d.db.ExecContext(ctx, `DELETE FROM mcp_tasks WHERE expires_at<=? AND status!='working'`, now.UnixMilli())
	return err
}

func (d *Database) taskSignalPath(id string) (string, error) {
	if _, err := hex.DecodeString(id); len(id) != 32 || err != nil {
		return "", fmt.Errorf("invalid stored sync task ID")
	}
	return d.path + ".mcp-cancel-" + id, nil
}

// SignalSyncTaskCancel uses an exclusive empty sidecar to signal the worker
// even during a SQLite write transaction. No caller ever opens an existing
// marker for writing or follows a symbolic link. The lease owner alone records
// the outcome, after the in-flight transaction has ended.
func (d *Database) SignalSyncTaskCancel(id string) error {
	path, err := d.taskSignalPath(id)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if errors.Is(err, fs.ErrExist) {
		_, err = d.SyncTaskCancelRequested(id)
		return err
	}
	if err != nil {
		return err
	}
	return f.Close()
}

// RemoveSyncTaskSignal cleans up the marker for a terminal or pruned task.
func (d *Database) RemoveSyncTaskSignal(id string) error {
	path, err := d.taskSignalPath(id)
	if err != nil {
		return err
	}
	if err := os.Remove(path); !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// SyncTaskCancelRequested checks the cooperative cancellation signal.
func (d *Database) SyncTaskCancelRequested(id string) (bool, error) {
	path, err := d.taskSignalPath(id)
	if err != nil {
		return false, err
	}
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() || info.Size() != 0 {
		return false, fmt.Errorf("invalid sync task cancellation sidecar")
	}
	return true, nil
}
