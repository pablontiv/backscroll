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

type mcpQuery func(context.Context, services.QueryService, startupResult) (map[string]any, error)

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
	Fields      string `json:"fields"`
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
	after, before, err := validateAndParseSearchRequest(args.Query, args.Fields, args.ContentType, args.After, args.Before, args.Limit, args.Offset, args.Relax)
	if err != nil {
		return nil, err
	}
	req := services.SearchRequest{Query: args.Query, Relax: args.Relax, Options: models.SearchOptions{
		Project: args.Project, AllProjects: args.AllProjects, Source: args.Source, SourcePath: args.SourcePath,
		After: after, Before: before, Role: args.Role, ContentType: args.ContentType, Tag: args.Tag,
		Limit: args.Limit, Offset: args.Offset,
	}}
	return func(ctx context.Context, service services.QueryService, _ startupResult) (map[string]any, error) {
		response, err := service.Search(ctx, req)
		if err != nil {
			return nil, err
		}
		var payload map[string]any
		if args.Fields == "full" {
			payload, err = mcpSearchPayload(searchModelResults(response.Results), args.MaxTokens)
		} else {
			payload, err = mcpSearchPayload(minimalSearchResults(response.Results), args.MaxTokens)
		}
		if err != nil {
			return nil, err
		}
		if args.Relax {
			payload["relaxation_stages"] = response.Provenance.RelaxationStages
		}
		if response.Provenance.CandidateLimitReached {
			payload["candidate_limit_reached"] = true
		}
		return payload, nil
	}, nil
}

func mcpSearchPayload[T any](results []T, maxTokens int) (map[string]any, error) {
	count := len(results)
	for maxTokens > 0 && len(results) > 0 {
		// Budget the selected projection, including field and record boundaries.
		encoded, err := json.MarshalIndent(results, "", "  ")
		if err != nil {
			return nil, err
		}
		if picokitoutput.TokenCount(string(encoded)) <= maxTokens {
			break
		}
		results = results[:len(results)-1]
	}
	return map[string]any{"results": results, "count": len(results), "omitted": count - len(results)}, nil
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
	return func(ctx context.Context, service services.QueryService, _ startupResult) (map[string]any, error) {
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
	return func(ctx context.Context, service services.QueryService, _ startupResult) (map[string]any, error) {
		sessions, err := service.List(ctx, storage.ListOptions{
			Project: args.Project, AllProjects: args.AllProjects, Order: args.Order, Limit: limit, Offset: args.Offset,
		})
		if err != nil {
			return nil, err
		}
		return map[string]any{"sessions": nonNilSlice(sessions), "count": len(sessions)}, nil
	}, nil
}

type mcpPatternsArgs struct {
	mcpScope
	Kind          string  `json:"kind"`
	Origin        string  `json:"origin"`
	Tag           string  `json:"tag"`
	MinSupport    int     `json:"min_support"`
	MinConfidence float64 `json:"min_confidence"`
	Pending       bool    `json:"pending"`
	Batch         int     `json:"batch"`
	Trend         bool    `json:"trend"`
	MinLength     int     `json:"min_length"`
	MaxLength     int     `json:"max_length"`
	After         string  `json:"after"`
	Before        string  `json:"before"`
	Limit         int     `json:"limit"`
	Offset        int     `json:"offset"`
}

func patternsTool(args mcpPatternsArgs) (mcpQuery, error) {
	if err := args.mcpScope.validate(); err != nil {
		return nil, err
	}
	if err := validatePatternsRequest(args.Kind, args.Project, args.AllProjects, args.Limit, args.Offset, args.Trend); err != nil {
		return nil, err
	}
	if err := validatePatternsNumbers(args.MinSupport, args.MinConfidence, args.Batch, args.MinLength, args.MaxLength); err != nil {
		return nil, err
	}
	if err := validatePatternsOrigin(args.Kind, args.Origin); err != nil {
		return nil, err
	}
	if err := validatePatternsTimeBounds(args.After, args.Before); err != nil {
		return nil, err
	}
	return func(ctx context.Context, service services.QueryService, _ startupResult) (map[string]any, error) {
		opts := storage.AggregateOptions{
			Project: args.Project, Tag: args.Tag, StartDate: args.After, EndDate: args.Before, Limit: args.Limit, Offset: args.Offset,
		}
		switch args.Kind {
		case "commands":
			if args.Trend {
				rows, err := service.DB.AggregateCommandsTrendContext(ctx, opts, nil)
				if err != nil {
					return nil, err
				}
				return commandTrendPayload(len(rows), groupCommandTrends(rows)), nil
			}
			rows, err := service.Commands(ctx, opts)
			return patternPayload(emptyPatternKind(args.Kind, len(rows)), rows, err)
		case "failures":
			if args.Trend {
				rows, census, err := service.DB.FailureTrendReportContext(ctx, opts, nil)
				if err != nil {
					return nil, err
				}
				buckets, total := groupFailureTrends(rows, census)
				return failureTrendPayload(len(rows), buckets, total), nil
			}
			rows, census, err := service.Failures(ctx, opts)
			payload, err := patternPayload(args.Kind, rows, err)
			if err != nil {
				return nil, err
			}
			payload["total_events"] = census.TotalEvents
			payload["signalled_events"] = census.SignalledEvents
			payload["unsignalled_events"] = census.UnsignalledEvents
			return payload, nil
		case "templates":
			rows, err := service.Templates(ctx, storage.TemplateQueryOpts{
				MinSupport: args.MinSupport, Project: args.Project, Tag: args.Tag, After: args.After, Before: args.Before,
			})
			return patternPayload(emptyPatternKind(args.Kind, len(rows)), services.PatternPage(rows, args.Limit, args.Offset), err)
		case "corrections":
			rows, err := service.Corrections(ctx, storage.CorrectionAggOpts{
				MinConfidence: args.MinConfidence, Origin: models.MessageOrigin(args.Origin), Project: args.Project,
				Tag: args.Tag, After: args.After, Before: args.Before, Offset: args.Offset,
				Limit: correctionLimit(args.Limit, args.Batch), PendingOnly: args.Pending,
			})
			return patternPayload(args.Kind, rows, err)
		default: // sequences (kind validated above)
			rows, total, err := service.Sequences(ctx, storage.LoadSequencesOpts{
				Project: args.Project, Tag: args.Tag, After: args.After, Before: args.Before,
			}, args.MinSupport, args.MinLength, args.MaxLength, args.Limit, args.Offset)
			return patternPayload(args.Kind, services.FormatSequencePatterns(rows, total), err)
		}
	}, nil
}

func patternPayload[T any](kind string, rows []T, err error) (map[string]any, error) {
	if err != nil {
		return nil, err
	}
	payload := map[string]any{"patterns": nonNilSlice(rows), "count": len(rows)}
	if kind != "" {
		payload["kind"] = kind
	}
	return payload, nil
}

// The CLI's empty flat command/template responses omit kind. For templates,
// this is based on eligibility before pagination, not the size of the page.
func emptyPatternKind(kind string, count int) string {
	if count == 0 {
		return ""
	}
	return kind
}

func statusTool(struct{}) (mcpQuery, error) {
	return func(ctx context.Context, service services.QueryService, startup startupResult) (map[string]any, error) {
		path := startup.Config.DatabasePath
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

func configTool(struct{}) (mcpQuery, error) {
	return func(_ context.Context, _ services.QueryService, startup startupResult) (map[string]any, error) {
		return configPayload(startup.Config, startup.inputs)
	}, nil
}

func validateTool(struct{}) (mcpQuery, error) {
	return func(ctx context.Context, service services.QueryService, startup startupResult) (map[string]any, error) {
		payload, diagnostics, err := validatePreparedIndex(ctx, service.DB, startup.Config.DatabasePath)
		if len(diagnostics) > 0 {
			payload = diagnosticPayload(diagnostics[0])
		}
		return payload, err
	}, nil
}

func runMCPQuery(ctx context.Context, policy startupPolicyFunc, stderr io.Writer, class startupCommandClass, query mcpQuery) (_ map[string]any, retErr error) {
	// Use the tool's CLI startup class only after validating arguments.
	if class == startupSnapshotRead {
		ctx = context.WithValue(ctx, mcpSnapshotContextKey{}, true)
	}
	startup := policy(ctx, stderr, class)
	defer func() { retErr = startup.release(retErr) }()
	if startup.Failure != nil {
		return nil, startup.Failure
	}
	cfg, err := startup.requireConfig()
	if err != nil {
		return nil, err
	}
	var service services.QueryService
	if class == startupSnapshotRead {
		db, diag, err := prepareIndex(ctx, cfg, indexDataRead)
		if diag != nil {
			return nil, indexDiagnosticError{diagnostic: *diag, cause: err}
		}
		if err != nil {
			return nil, err
		}
		defer func() { retErr = closeIndexDB(db, retErr) }()
		service.DB = db
	}
	payload, err := query(ctx, service, startup)
	if payload == nil || startupClassRetainsLease(class) {
		return payload, err
	}
	status, snapshot := "completed", false
	if startup.Warning != nil {
		switch startup.Warning.Code {
		case compat.CodeSyncInProgress, syncCancelled:
			status, snapshot = string(startup.Warning.Code), class == startupSnapshotRead
		}
	}
	payload["snapshot_read"], payload["sync_status"] = snapshot, status
	return payload, err
}
