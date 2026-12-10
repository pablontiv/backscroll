// Package mcp implements the stateless MCP JSON-RPC core and its transports.
package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"unicode/utf8"
)

// ProtocolVersion is the supported stateless MCP revision.
const ProtocolVersion = "2026-07-28"

const (
	versionKey      = "io.modelcontextprotocol/protocolVersion"
	capabilitiesKey = "io.modelcontextprotocol/clientCapabilities"
	serverInfoKey   = "io.modelcontextprotocol/serverInfo"
	maxFrame        = 1 << 20
	catalogTTL      = 300_000 // milliseconds
)

// Tool describes an operation. Call is invoked only for a valid request
// with object arguments, and must be safe to call concurrently.
type Tool struct {
	Name        string                                                         `json:"name"`
	Description string                                                         `json:"description"`
	InputSchema map[string]any                                                 `json:"inputSchema"`
	Call        func(context.Context, json.RawMessage) (map[string]any, error) `json:"-"`
	Mutates     bool                                                           `json:"-"`
	OpenWorld   bool                                                           `json:"-"`
}

type toolDefinition struct {
	Tool
	Annotations map[string]bool `json:"annotations"`
}

// Server holds immutable server metadata and tool definitions, not sessions.
type Server struct {
	version string
	tools   []toolDefinition
	tasks   TaskService
	jobs    map[string]TaskTool
}

// New constructs a server. Tool definitions (including their schemas) must
// remain immutable after registration.
func New(version string, tools []Tool) *Server {
	s := &Server{version: version, tools: make([]toolDefinition, 0, len(tools))}
	for _, tool := range tools {
		s.tools = append(s.tools, toolDefinition{tool, map[string]bool{
			"readOnlyHint": !tool.Mutates, "idempotentHint": !tool.Mutates, "openWorldHint": tool.OpenWorld,
		}})
	}
	return s
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`

	notification bool
}

func (r *response) fail(code int, message string) *response {
	r.Error = &rpcError{Code: code, Message: message}
	return r
}

// Object decodes an object and rejects duplicate members (including escaped
// spellings of the same name), rather than silently accepting the last value.
func Object(raw json.RawMessage) (map[string]json.RawMessage, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return nil, fmt.Errorf("expected JSON object")
	}
	members := map[string]json.RawMessage{}
	for d.More() {
		key, err := d.Token()
		if err != nil {
			return nil, err
		}
		name := key.(string) // Decoder only emits string keys inside an object.
		if _, exists := members[name]; exists {
			return nil, fmt.Errorf("duplicate member %q", name)
		}
		var value json.RawMessage
		if err := d.Decode(&value); err != nil {
			return nil, err
		}
		members[name] = value
	}
	if !json.Valid(raw) {
		return nil, fmt.Errorf("invalid JSON object")
	}
	return members, nil
}

func readString(raw json.RawMessage) (string, bool) {
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

func validID(id json.RawMessage) bool {
	if len(id) == 0 {
		return true // notification
	}
	return id[0] == '"' || ((id[0] == '-' || id[0] >= '0' && id[0] <= '9') && !bytes.ContainsAny(id, ".eE"))
}

func (s *Server) dispatch(ctx context.Context, frame []byte, headers http.Header) *response {
	r := &response{JSONRPC: "2.0"}
	if !utf8.Valid(frame) || !json.Valid(frame) {
		return r.fail(-32700, "Parse error")
	}
	body, err := Object(frame)
	method, _ := readString(body["method"])
	id := body["id"]
	if err != nil || string(body["jsonrpc"]) != `"2.0"` || method == "" || !validID(id) {
		return r.fail(-32600, "Invalid Request")
	}
	r.ID = id
	r.notification = id == nil
	params, err := Object(body["params"])
	if err != nil {
		return r.fail(-32602, "Invalid params: "+err.Error())
	}
	if id == nil {
		// Notifications do not carry request _meta. Never run a tool for one.
		if headers != nil && !matchingHeaders(headers, method, ProtocolVersion, "") {
			return r.fail(-32020, "MCP notification header mismatch")
		}
		return nil
	}
	meta, err := Object(params["_meta"])
	if err != nil {
		return r.fail(-32602, "Invalid _meta: "+err.Error())
	}
	var requested string
	if raw := meta[versionKey]; raw != nil {
		version, ok := readString(raw)
		if !ok || version == "" {
			return r.fail(-32602, "Invalid protocolVersion: expected a nonempty string")
		}
		requested = version
	}
	name, _ := readString(params["name"])
	if method == "resources/read" {
		name, _ = readString(params["uri"])
	}
	if headers != nil && !matchingHeaders(headers, method, requested, name) {
		return r.fail(-32020, "MCP header/body mismatch")
	}
	if requested == "" {
		return r.fail(-32602, "Missing protocolVersion in request _meta; supported: "+ProtocolVersion)
	}
	if requested != ProtocolVersion {
		r.fail(-32022, "Unsupported MCP protocol version")
		r.Error.Data = map[string]any{"requested": requested, "supported": []string{ProtocolVersion}}
		return r
	}
	caps, err := Object(meta[capabilitiesKey])
	if caps == nil || err != nil {
		return r.fail(-32602, "Invalid or missing clientCapabilities in request _meta: expected an object")
	}
	negotiated, err := taskCapability(caps)
	if err != nil {
		return r.fail(-32602, "Invalid client extension capabilities: "+err.Error())
	}
	result := map[string]any{
		"resultType": "complete", "_meta": map[string]any{serverInfoKey: map[string]string{"name": "backscroll", "version": s.version}},
	}
	switch method {
	case "server/discover":
		result["supportedVersions"] = []string{ProtocolVersion}
		capabilities := map[string]any{"tools": map[string]bool{"listChanged": false}}
		if s.tasks != nil {
			capabilities["extensions"] = map[string]any{TasksExtension: struct{}{}}
		}
		result["capabilities"] = capabilities
		result["ttlMs"], result["cacheScope"] = catalogTTL, "private"
	case "ping":
	case "tools/list":
		if params["cursor"] != nil {
			return r.fail(-32602, "Invalid tools/list cursor: the catalog has only one page")
		}
		result["tools"] = s.tools
		result["ttlMs"], result["cacheScope"] = catalogTTL, "private"
	case "tools/call":
		args := params["arguments"]
		if args != nil && args[0] != '{' {
			return r.fail(-32602, "Invalid params: arguments must be an object")
		}
		if job, ok := s.jobs[name]; ok {
			return job.call(ctx, r, args, negotiated, result)
		}
		for _, tool := range s.tools {
			if tool.Name == name {
				callTool(ctx, tool, args, result)
				r.Result = result
				return r
			}
		}
		return r.fail(-32602, "Unknown or missing tool name")
	case "tasks/get", "tasks/cancel":
		if s.tasks != nil {
			return s.taskMethod(ctx, r, params, negotiated, method == "tasks/cancel", result)
		}
		fallthrough
	default:
		return r.fail(-32601, "Method not found; supported MCP revision: "+ProtocolVersion)
	}
	r.Result = result
	return r
}

func callTool(ctx context.Context, tool toolDefinition, args json.RawMessage, result map[string]any) {
	structured, err := tool.Call(ctx, args)
	setToolResult(structured, err, result)
}

func setToolResult(structured map[string]any, err error, result map[string]any) {
	var text string
	// A failed diagnostic can return a structured report alongside its error.
	if structured != nil || err == nil {
		encoded, encodeErr := json.Marshal(structured)
		if encodeErr == nil {
			result["structuredContent"] = json.RawMessage(encoded)
			text = string(encoded)
		} else if err == nil {
			err = encodeErr
		}
	}
	if err != nil {
		result["isError"] = true
		text = err.Error()
	}
	result["content"] = []map[string]string{{"type": "text", "text": text}}
}
