package storage

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/pablontiv/backscroll/internal/compat"
)

const sqlV22 = `
CREATE TABLE mcp_tasks (
    task_id TEXT PRIMARY KEY NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('working', 'completed', 'failed', 'cancelled')),
    phase TEXT NOT NULL CHECK (phase IN ('discovery', 'hashing', 'parsing', 'commit')),
    progress_json TEXT NOT NULL,
    result_json TEXT,
    error_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_mcp_tasks_working ON mcp_tasks(status) WHERE status = 'working';
CREATE INDEX idx_mcp_tasks_expiry ON mcp_tasks(expires_at);
`

func applyV22(ctx context.Context, tx *sql.Tx, _ compat.SchemaShape) error {
	if _, err := tx.ExecContext(ctx, sqlV22); err != nil {
		return fmt.Errorf("apply v22 MCP sync tasks: %w", err)
	}
	return recordMigration(ctx, tx, 22, "V22 MCP sync tasks", sqlV22, "record migration v22")
}
