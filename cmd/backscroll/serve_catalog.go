package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/pablontiv/backscroll/internal/mcp"
	"github.com/pablontiv/backscroll/internal/services"
)

func makeMCPTool[T any](policy startupPolicyFunc, stderr io.Writer, name, description string, schema map[string]any, defaults T, prepare func(T) (mcpQuery, error)) mcp.Tool {
	allowed := schema["properties"].(map[string]any)
	return mcp.Tool{
		Name: name, Description: description, InputSchema: schema,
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
			return runMCPQuery(ctx, policy, stderr, query)
		},
	}
}

func mcpCatalog(policy startupPolicyFunc, stderr io.Writer) []mcp.Tool {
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
	}, "kind")
	return []mcp.Tool{
		makeMCPTool(policy, stderr, "backscroll_search", "Search the ranked perennial index. Dates use YYYY-MM-DD (after inclusive, before exclusive).", search, mcpSearchArgs{Limit: 20}, searchTool),
		makeMCPTool(policy, stderr, "backscroll_context", "Retrieve indexed records around an exact UUID or source path and ordinal.", neighborhood,
			mcpContextArgs{Before: 5, After: 5, MaxTokens: services.DefaultContextMaxTokens}, contextTool),
		makeMCPTool(policy, stderr, "backscroll_list", "List indexed sessions. Use recent or limit, not both; recent requires descending order.", list, mcpListArgs{Order: "timestamp:desc"}, listTool),
		makeMCPTool(policy, stderr, "backscroll_patterns", "Aggregate patterns. Origin applies to corrections only. Dates use YYYY-MM-DD or RFC3339 (after inclusive, before exclusive).",
			patterns, mcpPatternsArgs{Limit: 20, MinSupport: 3, MinConfidence: 0.6}, patternsTool),
		makeMCPTool(policy, stderr, "backscroll_status", "Report the database path, index health, counts, and freshness.", object(map[string]any{}), struct{}{}, statusTool),
	}
}
