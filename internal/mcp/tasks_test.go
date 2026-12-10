package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type taskStub struct {
	started, synced, polled int
}

func (s *taskStub) Start(context.Context) (Task, error) {
	s.started++
	if s.started == 2 {
		return Task{}, errors.New("cannot start sync")
	}
	return Task{ID: "handle", Status: "working"}, nil
}

func (s *taskStub) Sync(context.Context) (map[string]any, error) {
	s.synced++
	return map[string]any{"sync_status": "completed"}, nil
}

func (s *taskStub) Get(_ context.Context, id string, cancel bool) (Task, error) {
	s.polled++
	switch id {
	case "missing":
		return Task{}, ErrTaskNotFound
	case "broken":
		return Task{}, errors.New("database error")
	}
	status := "completed"
	if cancel {
		status = "cancelled"
	}
	return Task{ID: id, Status: status, Phase: "commit", Progress: json.RawMessage(`{"files":1}`)}, nil
}

func TestTasksRequestNegotiation(t *testing.T) {
	stub := &taskStub{}
	handler := NewWithTasks("dev", nil, stub).HTTP("")
	yes := `{"extensions":{"io.modelcontextprotocol/tasks":{}}}`
	no := `{}`
	for _, tc := range []struct {
		method, caps, args, want string
		status                   int
	}{
		{"server/discover", no, "", `"extensions":{"io.modelcontextprotocol/tasks":{}}`, 200},
		{"tools/list", no, "", `"readOnlyHint":false`, 200},
		{"tools/call", no, `,"arguments":{"async_only":true}`, `"code":"unsupported_capability"`, 400},
		{"tasks/get", no, `,"taskId":"handle"`, `"code":"unsupported_capability"`, 400},
		{"tools/call", `{"extensions":{"io.modelcontextprotocol/tasks":false}}`, "", `"code":-32602`, 400},
		{"tools/call", yes, `,"arguments":{"async_only":null}`, `"code":-32602`, 400},
		{"tools/call", yes, `,"arguments":{"force":true}`, `"code":-32602`, 400},
		{"tools/call", yes, `,"arguments":{"async_only":true,"async_only":false}`, `"code":-32602`, 400},
		{"tasks/get", yes, `,"taskId":""`, `"code":-32602`, 400},
		{"tools/call", yes, "", `"resultType":"task","status":"working","taskId":"handle"`, 200},
		{"tools/call", yes, "", `"isError":true`, 200},
		{"tools/call", no, `,"arguments":{"async_only":false}`, `"sync_status":"completed"`, 200},
		{"tasks/get", yes, `,"taskId":"handle"`, `"taskId":"handle","status":"completed"`, 200},
		{"tasks/cancel", yes, `,"taskId":"handle"`, `"taskId":"handle","status":"cancelled"`, 200},
		{"tasks/get", yes, `,"taskId":"missing"`, `"code":"task_not_found_or_expired"`, 400},
		{"tasks/get", yes, `,"taskId":"broken"`, `"code":-32603`, 400},
	} {
		params := tc.args
		if tc.method == "tools/call" {
			params += `,"name":"backscroll_sync"`
		}
		frame := fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":%q,"params":{"_meta":{"io.modelcontextprotocol/protocolVersion":%q,"io.modelcontextprotocol/clientCapabilities":%s}%s}}`, tc.method, ProtocolVersion, tc.caps, params)
		req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(frame))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		req.Header.Set("Mcp-Protocol-Version", ProtocolVersion)
		req.Header.Set("Mcp-Method", tc.method)
		if tc.method == "tools/call" {
			req.Header.Set("Mcp-Name", "backscroll_sync")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.want) {
			t.Errorf("%s: HTTP %d %s; want %d %s", frame, w.Code, w.Body, tc.status, tc.want)
		}
	}
	if stub.started != 2 || stub.synced != 1 || stub.polled != 4 {
		t.Fatalf("invalid requests had side effects: %+v", stub)
	}
}

func TestAdditionalTaskTool(t *testing.T) {
	sync, rebuild := &taskStub{}, &taskStub{}
	s := NewWithTasks("dev", nil, sync, TaskTool{Name: "backscroll_rebuild", Start: rebuild.Start, Inline: rebuild.Sync})
	for _, caps := range []string{`{}`, `{"extensions":{"io.modelcontextprotocol/tasks":{}}}`} {
		frame := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"backscroll_rebuild","_meta":{%q:%q,%q:%s}}}`,
			versionKey, ProtocolVersion, capabilitiesKey, caps)
		r := s.dispatch(t.Context(), []byte(frame), nil)
		if r.Error != nil {
			t.Fatal(r.Error)
		}
	}
	if rebuild.synced != 1 || rebuild.started != 1 || sync.started != 0 || sync.synced != 0 {
		t.Fatalf("rebuild routed incorrectly: sync=%+v rebuild=%+v", sync, rebuild)
	}
}
