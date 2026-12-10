package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/pablontiv/backscroll/internal/mcp"
	"github.com/pablontiv/backscroll/internal/services"
)

func makeMCPTool[T any](policy startupPolicyFunc, stderr io.Writer, class startupCommandClass, name, description string, schema map[string]any, defaults T, prepare func(T) (mcpQuery, error)) mcp.Tool {
	allowed := schema["properties"].(map[string]any)
	return mcp.Tool{
		Name: name, Description: description, InputSchema: schema,
		Mutates: startupClassRetainsLease(class), OpenWorld: class == startupRemediation,
		Call: func(ctx context.Context, raw json.RawMessage) (map[string]any, error) {
			args := defaults
			members, err := mcp.Object(raw)
			if err != nil {
				return nil, fmt.Errorf("invalid tool arguments: %w", err)
			}
			for key, value := range members {
				if _, ok := allowed[key]; !ok {
					return nil, fmt.Errorf("invalid tool arguments: unknown member %q", key)
				}
				if string(value) == "null" {
					return nil, fmt.Errorf("invalid tool arguments: omit optional arguments instead of setting %q to null", key)
				}
			}
			if len(raw) != 0 {
				if err := json.Unmarshal(raw, &args); err != nil {
					return nil, fmt.Errorf("invalid tool arguments: %w", err)
				}
			}
			query, err := prepare(args)
			if err != nil {
				return nil, err
			}
			return runMCPQuery(ctx, policy, stderr, class, query)
		},
	}
}

func mcpCatalog(policy startupPolicyFunc, stderr io.Writer, syncService *startupSyncService) []mcp.Tool {
	text := map[string]any{"type": "string"}
	identifier := map[string]any{"type": "string", "minLength": 1}
	boolean := map[string]any{"type": "boolean"}
	nonnegative := map[string]any{"type": "integer", "minimum": 0}
	limit := map[string]any{"type": "integer", "minimum": 0, "default": 20}
	enum := func(values ...string) map[string]any { return map[string]any{"type": "string", "enum": values} }
	object := func(properties map[string]any, required ...string) map[string]any {
		schema := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
		if len(required) != 0 {
			schema["required"] = required
		}
		return schema
	}
	scoped := func(properties map[string]any, required ...string) map[string]any {
		properties["project"], properties["all_projects"] = identifier, boolean
		a := object(properties, required...)
		a["oneOf"] = []map[string]any{
			{"required": []string{"project"}, "properties": map[string]any{"all_projects": map[string]any{"const": false}}},
			{"required": []string{"all_projects"}, "properties": map[string]any{"all_projects": map[string]any{"const": true}},
				"not": map[string]any{"required": []string{"project"}}},
		}
		return a
	}
	search := scoped(map[string]any{
		"query": identifier, "source": text, "source_path": text, "after": text, "before": text, "role": text,
		"content_type": enum("text", "code", "tool", "reasoning"), "tag": text, "relax": boolean,
		"limit":  map[string]any{"type": "integer", "minimum": 0, "maximum": 300, "default": 20},
		"offset": nonnegative, "max_tokens": nonnegative,
		"fields": map[string]any{"type": "string", "enum": []string{"minimal", "full"}, "default": "minimal"},
	}, "query")
	window := map[string]any{"type": "integer", "minimum": 0, "maximum": 50, "default": 5}
	neighborhood := object(map[string]any{
		"uuid": identifier, "source_path": identifier, "ordinal": map[string]any{"type": "integer"},
		"before": window, "after": window,
		"max_tokens": map[string]any{"type": "integer", "minimum": services.MinContextMaxTokens, "maximum": services.MaxContextMaxTokens, "default": services.DefaultContextMaxTokens},
	})
	neighborhood["oneOf"] = []map[string]any{
		{"required": []string{"uuid"}, "not": map[string]any{"anyOf": []map[string]any{
			{"required": []string{"source_path"}}, {"required": []string{"ordinal"}},
		}}},
		{"required": []string{"source_path", "ordinal"}, "not": map[string]any{"required": []string{"uuid"}}},
	}
	list := scoped(map[string]any{
		"recent": nonnegative, "order": enum("timestamp:desc", "timestamp:asc"), "limit": limit, "offset": nonnegative,
	})
	list["not"] = map[string]any{"required": []string{"recent", "limit"}}
	patterns := scoped(map[string]any{
		"kind":   enum("commands", "failures", "templates", "sequences", "corrections"),
		"origin": enum("human", "assistant", "system", "automation", "unknown"), "tag": text,
		"min_support":    map[string]any{"type": "integer", "minimum": 0, "default": 3},
		"min_confidence": map[string]any{"type": "number", "minimum": 0, "maximum": 1, "default": 0.6},
		"after":          text, "before": text, "limit": limit, "offset": nonnegative,
		"pending":    map[string]any{"type": "boolean", "default": false, "description": "Corrections only: omit candidates with a correction annotation."},
		"batch":      map[string]any{"type": "integer", "minimum": 0, "default": 0, "description": "Corrections only: a positive batch replaces a limit of 20."},
		"trend":      map[string]any{"type": "boolean", "default": false, "description": "Weekly buckets for commands and failures."},
		"min_length": map[string]any{"type": "integer", "minimum": 0, "default": 2, "description": "Minimum sequence length (0 uses 2)."},
		"max_length": map[string]any{"type": "integer", "minimum": 0, "default": 6, "description": "Maximum sequence length (0 uses 6)."},
	}, "kind")
	patterns["if"] = map[string]any{"required": []string{"trend"}, "properties": map[string]any{"trend": map[string]any{"const": true}}}
	patterns["then"] = map[string]any{"properties": map[string]any{"kind": enum("commands", "failures")}}
	annotation := object(map[string]any{"uuid": text, "path": text, "ordinal": nonnegative, "kind": identifier, "label": identifier}, "kind", "label")
	annotation["anyOf"] = []map[string]any{
		{"required": []string{"uuid"}, "properties": map[string]any{"uuid": identifier}},
		{"required": []string{"path", "ordinal"}, "properties": map[string]any{"path": identifier}},
	}
	recovery := object(map[string]any{"from": identifier,
		"dry_run": map[string]any{"type": "boolean", "default": false}}, "from")
	return []mcp.Tool{
		makeMCPTool(policy, stderr, startupMutation, "backscroll_annotate", "Upsert an annotation on an indexed message by UUID or legacy path and ordinal.", annotation, mcpAnnotateArgs{}, annotateTool),
		makeMCPTool(policy, stderr, startupRemediation, "backscroll_recover", "Recover a database path on the server filesystem into the active index. Trusted clients only; preview with dry_run=true.", recovery, mcpRecoverArgs{}, recoverTool(stderr, syncService)),
		makeMCPTool(policy, stderr, startupSnapshotRead, "backscroll_search", "Search the ranked perennial index. Dates use YYYY-MM-DD (after inclusive, before exclusive).", search, mcpSearchArgs{Limit: 20, Fields: "minimal"}, searchTool),
		makeMCPTool(policy, stderr, startupSnapshotRead, "backscroll_context", "Retrieve indexed records around an exact UUID or source path and ordinal.", neighborhood,
			mcpContextArgs{Before: 5, After: 5, MaxTokens: services.DefaultContextMaxTokens}, contextTool),
		makeMCPTool(policy, stderr, startupSnapshotRead, "backscroll_list", "List indexed sessions. Use recent or limit, not both; recent requires descending order.", list, mcpListArgs{Order: "timestamp:desc"}, listTool),
		makeMCPTool(policy, stderr, startupSnapshotRead, "backscroll_patterns", "Aggregate patterns. Origin applies to corrections only. Dates use YYYY-MM-DD or RFC3339 (after inclusive, before exclusive).",
			patterns, mcpPatternsArgs{Limit: 20, MinSupport: 3, MinConfidence: 0.6, MinLength: 2, MaxLength: 6}, patternsTool),
		makeMCPTool(policy, stderr, startupSnapshotRead, "backscroll_status", "Report the database path, index health, counts, and freshness.", object(map[string]any{}), struct{}{}, statusTool),
		makeMCPTool(policy, stderr, startupMetadataRead, "backscroll_config", "Show the effective database path, session directories, and active input manifests.", object(map[string]any{}), struct{}{}, configTool),
		makeMCPTool(policy, stderr, startupSnapshotRead, "backscroll_validate", "Check prepared index integrity, including FTS5 membership and routing.", object(map[string]any{}), struct{}{}, validateTool),
	}
}
