package main

import (
	"context"
	"fmt"
	"io"
	"strings"

	"github.com/pablontiv/backscroll/internal/recovery"
	"github.com/pablontiv/backscroll/internal/services"
)

type mcpAnnotateArgs struct {
	UUID    string `json:"uuid"`
	Path    string `json:"path"`
	Ordinal *int   `json:"ordinal"`
	Kind    string `json:"kind"`
	Label   string `json:"label"`
}

func annotateTool(args mcpAnnotateArgs) (mcpQuery, error) {
	if err := validateAnnotation(args.UUID, args.Path, args.Ordinal, args.Kind, args.Label); err != nil {
		return nil, err
	}
	return func(ctx context.Context, _ services.QueryService, startup startupResult) (map[string]any, error) {
		if err := annotateIndex(ctx, startup.Config, args.UUID, args.Path, args.Ordinal, args.Kind, args.Label); err != nil {
			return nil, err
		}
		result := map[string]any{"annotation_status": "completed", "kind": args.Kind, "label": args.Label}
		if args.UUID != "" {
			result["uuid"] = args.UUID
		}
		if args.Path != "" {
			result["path"] = args.Path
		}
		if args.Ordinal != nil {
			result["ordinal"] = *args.Ordinal
		}
		return result, nil
	}, nil
}

type mcpRecoverArgs struct {
	From   string `json:"from"`
	DryRun bool   `json:"dry_run"`
}

func recoverTool(stderr io.Writer, syncService *startupSyncService) func(mcpRecoverArgs) (mcpQuery, error) {
	return func(args mcpRecoverArgs) (mcpQuery, error) {
		if strings.TrimSpace(args.From) == "" || strings.ContainsRune(args.From, 0) {
			return nil, fmt.Errorf("from must be a nonempty server filesystem path without NUL bytes")
		}
		return func(ctx context.Context, _ services.QueryService, startup startupResult) (map[string]any, error) {
			outcome, err := runRecovery(ctx, stderr, startup, syncService, recovery.Execute, args.From, args.DryRun)
			if err != nil && !outcome.installed {
				return nil, err
			}
			// Include the report if post-install sync fails: the replacement
			// already happened and retrying recovery is not a rollback.
			return map[string]any{
				"dry_run": args.DryRun, "installed": outcome.installed, "active_path": outcome.ActivePath,
				"backup_path": outcome.BackupPath, "input_counts": outcome.InputCounts,
				"exact_duplicates": outcome.ExactDuplicates, "final_count": outcome.FinalCount,
			}, err
		}, nil
	}
}
