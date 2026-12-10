package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	picokitoutput "github.com/pablontiv/picokit/output"

	"github.com/pablontiv/backscroll/internal/compat"
	"github.com/pablontiv/backscroll/internal/models"
	"github.com/pablontiv/backscroll/internal/services"
	"github.com/pablontiv/backscroll/internal/storage"
)

type mcpQuery func(context.Context, services.QueryService, string) (map[string]any, error)

type mcpScope struct {
	Project     string `json:"project"`
	AllProjects bool   `json:"all_projects"`
}

func (s mcpScope) validate() error {
	if (s.Project != "") == s.AllProjects || (s.Project != "" && strings.TrimSpace(s.Project) == "") {
		return fmt.Errorf("provide exactly one project scope: project or all_projects=true")
	}
	return nil
}

type mcpSearchArgs struct {
	mcpScope
	Query       string `json:"query"`
	Source      string `json:"source"`
	SourcePath  string `json:"source_path"`
	After       string `json:"after"`
	Before      string `json:"before"`
	Role        string `json:"role"`
	ContentType string `json:"content_type"`
	Tag         string `json:"tag"`
	Limit       int    `json:"limit"`
	Offset      int    `json:"offset"`
	MaxTokens   int    `json:"max_tokens"`
	Relax       bool   `json:"relax"`
}

func searchTool(args mcpSearchArgs) (mcpQuery, error) {
	if err := args.mcpScope.validate(); err != nil {
		return nil, err
	}
	if args.MaxTokens < 0 {
		return nil, fmt.Errorf("max_tokens must be >= 0")
	}
	after, before, err := validateAndParseSearchRequest(args.Query, "minimal", args.ContentType, args.After, args.Before, args.Limit, args.Offset, args.Relax)
	if err != nil {
		return nil, err
	}
	req := services.SearchRequest{Query: args.Query, Relax: args.Relax, Options: models.SearchOptions{
		Project: args.Project, AllProjects: args.AllProjects, Source: args.Source, SourcePath: args.SourcePath,
		After: after, Before: before, Role: args.Role, ContentType: args.ContentType, Tag: args.Tag,
		Limit: args.Limit, Offset: args.Offset,
	}}
	return func(ctx context.Context, service services.QueryService, _ string) (map[string]any, error) {
		response, err := service.Search(ctx, req)
		if err != nil {
			return nil, err
		}
		results := minimalSearchResults(response.Results)
		count := len(results)
		if args.MaxTokens > 0 {
			for len(results) > 0 {
				// Include field and record boundaries as in CLI JSON.
				encoded, err := json.MarshalIndent(results, "", "  ")
				if err != nil {
					return nil, err
				}
				if picokitoutput.TokenCount(string(encoded)) <= args.MaxTokens {
					break
				}
				results = results[:len(results)-1]
			}
		}
		payload := map[string]any{"results": results, "count": len(results), "omitted": count - len(results)}
		if args.Relax {
			payload["relaxation_stages"] = response.Provenance.RelaxationStages
		}
		if response.Provenance.CandidateLimitReached {
			payload["candidate_limit_reached"] = true
		}
		return payload, nil
	}, nil
}

type mcpContextArgs struct {
	UUID       *string `json:"uuid"`
	SourcePath *string `json:"source_path"`
	Ordinal    *int64  `json:"ordinal"`
	Before     int     `json:"before"`
	After      int     `json:"after"`
	MaxTokens  int     `json:"max_tokens"`
}

func contextTool(args mcpContextArgs) (mcpQuery, error) {
	req := services.ContextRequest(args)
	if err := services.ValidateContextRequest(req); err != nil {
		return nil, err
	}
	return func(ctx context.Context, service services.QueryService, _ string) (map[string]any, error) {
		response, err := service.Context(ctx, req)
		if err != nil {
			switch {
			case errors.Is(err, storage.ErrContextRecordNotFound):
				return nil, fmt.Errorf("context_not_found: %w", err)
			case errors.Is(err, storage.ErrContextRecordAmbiguous):
				return nil, fmt.Errorf("context_ambiguous: %w", err)
			default:
				return nil, err
			}
		}
		encoded, fits, err := contextSuccessfulPayloadWithinBudget(response.Records, outputJSON, req.MaxTokens)
		if err != nil {
			return nil, err
		}
		if !fits {
			return nil, fmt.Errorf("context_budget_too_small: max_tokens %d cannot fit the anchor and required metadata", req.MaxTokens)
		}
		var payload map[string]any
		d := json.NewDecoder(bytes.NewReader(encoded))
		d.UseNumber()
		if err := d.Decode(&payload); err != nil {
			return nil, err
		}
		return payload, nil
	}, nil
}

type mcpListArgs struct {
	mcpScope
	Recent *int   `json:"recent"`
	Order  string `json:"order"`
	Limit  *int   `json:"limit"`
	Offset int    `json:"offset"`
}

func listTool(args mcpListArgs) (mcpQuery, error) {
	if err := args.mcpScope.validate(); err != nil {
		return nil, err
	}
	if args.Order != "timestamp:desc" && args.Order != "timestamp:asc" {
		return nil, fmt.Errorf("order must be timestamp:desc or timestamp:asc")
	}
	limit := 20
	if args.Recent != nil {
		if args.Limit != nil || args.Order != "timestamp:desc" {
			return nil, fmt.Errorf("recent requires timestamp:desc and cannot be combined with limit")
		}
		limit = *args.Recent
	} else if args.Limit != nil {
		limit = *args.Limit
	}
	if err := validateListNumbers(limit, limit, args.Offset); err != nil {
		return nil, err
	}
	return func(ctx context.Context, service services.QueryService, _ string) (map[string]any, error) {
		sessions, err := service.List(ctx, storage.ListOptions{
			Project: args.Project, AllProjects: args.AllProjects, Order: args.Order, Limit: limit, Offset: args.Offset,
		})
		return map[string]any{"sessions": nonNilSlice(sessions), "count": len(sessions)}, err
	}, nil
}

type mcpPatternsArgs struct {
	mcpScope
	Kind          string  `json:"kind"`
	Origin        string  `json:"origin"`
	Tag           string  `json:"tag"`
	MinSupport    int     `json:"min_support"`
	MinConfidence float64 `json:"min_confidence"`
	After         string  `json:"after"`
	Before        string  `json:"before"`
	Limit         int     `json:"limit"`
	Offset        int     `json:"offset"`
}

func patternsTool(args mcpPatternsArgs) (mcpQuery, error) {
	if err := args.mcpScope.validate(); err != nil {
		return nil, err
	}
	if err := validatePatternsRequest(args.Kind, args.Project, args.AllProjects, args.Limit, args.Offset, false); err != nil {
		return nil, err
	}
	if err := validatePatternsNumbers(args.MinSupport, args.MinConfidence, 0, 2, 6); err != nil {
		return nil, err
	}
	if err := validatePatternsOrigin(args.Kind, args.Origin); err != nil {
		return nil, err
	}
	if err := validatePatternsTimeBounds(args.After, args.Before); err != nil {
		return nil, err
	}
	return func(ctx context.Context, service services.QueryService, _ string) (map[string]any, error) {
		opts := storage.AggregateOptions{
			Project: args.Project, Tag: args.Tag, StartDate: args.After, EndDate: args.Before, Limit: args.Limit, Offset: args.Offset,
		}
		switch args.Kind {
		case "commands":
			rows, err := service.Commands(ctx, opts)
			return patternPayload(args.Kind, rows), err
		case "failures":
			rows, census, err := service.Failures(ctx, opts)
			payload := patternPayload(args.Kind, rows)
			payload["total_events"] = census.TotalEvents
			payload["signalled_events"] = census.SignalledEvents
			payload["unsignalled_events"] = census.UnsignalledEvents
			return payload, err
		case "templates":
			rows, err := service.Templates(ctx, storage.TemplateQueryOpts{
				MinSupport: args.MinSupport, Project: args.Project, Tag: args.Tag, After: args.After, Before: args.Before,
			})
			return patternPayload(args.Kind, services.PatternPage(rows, args.Limit, args.Offset)), err
		case "corrections":
			rows, err := service.Corrections(ctx, storage.CorrectionAggOpts{
				MinConfidence: args.MinConfidence, Origin: models.MessageOrigin(args.Origin), Project: args.Project,
				Tag: args.Tag, After: args.After, Before: args.Before, Limit: args.Limit, Offset: args.Offset,
			})
			return patternPayload(args.Kind, rows), err
		default: // sequences (kind validated above)
			rows, total, err := service.Sequences(ctx, storage.LoadSequencesOpts{
				Project: args.Project, Tag: args.Tag, After: args.After, Before: args.Before,
			}, args.MinSupport, 2, 6, args.Limit, args.Offset)
			return patternPayload(args.Kind, services.FormatSequencePatterns(rows, total)), err
		}
	}, nil
}

func patternPayload[T any](kind string, rows []T) map[string]any {
	return map[string]any{"kind": kind, "patterns": nonNilSlice(rows), "count": len(rows)}
}

func nonNilSlice[T any](rows []T) []T {
	if rows == nil {
		return []T{}
	}
	return rows
}

func statusTool(struct{}) (mcpQuery, error) {
	return func(ctx context.Context, service services.QueryService, path string) (map[string]any, error) {
		response, err := service.Status(ctx, services.StatusRequest{})
		if err != nil {
			return nil, err
		}
		info, err := os.Stat(path)
		if err != nil {
			return nil, fmt.Errorf("stat database: %w", err)
		}
		return statusPayload(path, info.Size(), response.Stats), nil
	}, nil
}

func runMCPQuery(ctx context.Context, policy startupPolicyFunc, stderr io.Writer, query mcpQuery) (payload map[string]any, retErr error) {
	// Exactly the same preflight, canonical lock and committed WAL handoff as
	// a CLI snapshot-read invocation. No startup work for protocol discovery.
	startup := policy(context.WithValue(ctx, mcpSnapshotContextKey{}, true), stderr, startupSnapshotRead)
	defer func() { retErr = startup.release(retErr) }()
	if startup.Failure != nil {
		return nil, startup.Failure
	}
	cfg, err := startup.requireConfig()
	if err != nil {
		return nil, err
	}
	db, diag, err := prepareIndex(ctx, cfg, indexDataRead)
	if diag != nil {
		return nil, indexDiagnosticError{diagnostic: *diag, cause: err}
	}
	if err != nil {
		return nil, err
	}
	defer func() { retErr = closeIndexDB(db, retErr) }()
	payload, err = query(ctx, services.QueryService{DB: db}, cfg.DatabasePath)
	if err != nil {
		return nil, err
	}
	status, snapshot := "completed", false
	if startup.Warning != nil {
		switch startup.Warning.Code {
		case compat.CodeSyncInProgress, syncCancelled:
			status, snapshot = string(startup.Warning.Code), true
		}
	}
	payload["snapshot_read"], payload["sync_status"] = snapshot, status
	return payload, nil
}
