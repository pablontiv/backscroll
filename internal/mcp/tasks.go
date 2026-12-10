package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// TasksExtension is the negotiated MCP Tasks extension identifier.
const TasksExtension = "io.modelcontextprotocol/tasks"

// ErrTaskNotFound also covers expired handles, which are no longer addressable.
var ErrTaskNotFound = errors.New("task not found or expired")

// Task is the protocol view of the committed state of a task.
type Task struct {
	ID        string          `json:"taskId"`
	Status    string          `json:"status"`
	Phase     string          `json:"phase"`
	Progress  json.RawMessage `json:"progress"`
	Result    json.RawMessage `json:"result,omitempty"`
	Error     json.RawMessage `json:"error,omitempty"`
	ExpiresAt time.Time       `json:"expiresAt"`
}

// TaskService provides Backscroll sync and task operations. Start must commit
// the handle before returning and must not bind job lifetime to the request.
type TaskService interface {
	Start(context.Context) (Task, error)
	Sync(context.Context) (map[string]any, error)
	Get(context.Context, string, bool) (Task, error)
}

// TaskTool runs a mutation inline or publishes it to the shared task journal.
// It accepts only the optional boolean async_only argument.
type TaskTool struct {
	Name, Description string
	Start             func(context.Context) (Task, error)
	Inline            func(context.Context) (map[string]any, error)
}

// NewWithTasks exposes backscroll_sync and any additional task-capable tools.
func NewWithTasks(version string, tools []Tool, tasks TaskService, extra ...TaskTool) *Server {
	jobs := append([]TaskTool{{Name: "backscroll_sync", Description: "Synchronize configured inputs. Negotiate Tasks for a durable handle, or run a bounded inline sync.",
		Start: tasks.Start, Inline: tasks.Sync}}, extra...)
	catalog := append([]Tool(nil), tools...)
	for _, job := range jobs {
		catalog = append(catalog, Tool{Name: job.Name, Description: job.Description, Mutates: true,
			InputSchema: map[string]any{"type": "object", "additionalProperties": false,
				"properties": map[string]any{"async_only": map[string]any{"type": "boolean"}}}})
	}
	s := New(version, catalog)
	s.tasks = tasks
	s.jobs = make(map[string]TaskTool, len(jobs))
	for _, job := range jobs {
		s.jobs[job.Name] = job
	}
	return s
}

func taskCapability(caps map[string]json.RawMessage) (bool, error) {
	extensions, err := Object(caps["extensions"])
	if err != nil {
		return false, err
	}
	config, err := Object(extensions[TasksExtension])
	return config != nil, err
}

func unsupportedTasks(r *response) *response {
	r.fail(-32000, "Client did not advertise MCP Tasks")
	r.Error.Data = map[string]string{"code": "unsupported_capability", "extension": TasksExtension}
	return r
}

func (job TaskTool) call(ctx context.Context, r *response, raw json.RawMessage, negotiated bool, result map[string]any) *response {
	args, err := Object(raw)
	if err != nil {
		return r.fail(-32602, "Invalid "+job.Name+" arguments: "+err.Error())
	}
	for key, value := range args {
		if key != "async_only" || (string(value) != "true" && string(value) != "false") {
			return r.fail(-32602, job.Name+" accepts only the optional boolean async_only")
		}
	}
	if !negotiated {
		if string(args["async_only"]) == "true" {
			return unsupportedTasks(r)
		}
		structured, err := job.Inline(ctx)
		setToolResult(structured, err, result)
	} else {
		task, err := job.Start(ctx)
		if err != nil {
			setToolResult(nil, err, result)
		} else {
			result["resultType"], result["taskId"], result["status"] = "task", task.ID, task.Status
			result["pollIntervalMs"], result["expiresAt"] = 2000, task.ExpiresAt
		}
	}
	r.Result = result
	return r
}

func (s *Server) taskMethod(ctx context.Context, r *response, params map[string]json.RawMessage, negotiated, cancel bool, result map[string]any) *response {
	id, ok := readString(params["taskId"])
	if !ok || strings.TrimSpace(id) == "" || len(id) > 128 {
		return r.fail(-32602, "Expected a nonempty taskId of at most 128 bytes")
	}
	if !negotiated {
		return unsupportedTasks(r)
	}
	task, err := s.tasks.Get(ctx, id, cancel)
	if errors.Is(err, ErrTaskNotFound) {
		r.fail(-32000, ErrTaskNotFound.Error())
		r.Error.Data = map[string]string{"code": "task_not_found_or_expired"}
		return r
	}
	if err != nil {
		return r.fail(-32603, "Task lookup failed: "+err.Error())
	}
	r.Result = struct {
		Task
		ResultType     string `json:"resultType"`
		PollIntervalMs int    `json:"pollIntervalMs"`
		Meta           any    `json:"_meta"`
	}{task, "complete", 2000, result["_meta"]}
	return r
}
