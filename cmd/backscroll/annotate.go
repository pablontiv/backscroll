package main

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/spf13/cobra"

	"github.com/pablontiv/backscroll/internal/config"
)

func newAnnotateCmd(stdout, stderr io.Writer) *cobra.Command {
	var (
		uuid    string
		path    string
		ordinal int
		kind    string
		label   string
	)

	cmd := &cobra.Command{
		Use:          "annotate",
		Short:        "Annotate a message (agent-classification loop write surface)",
		SilenceUsage: true,
		Long: `Annotate a message with a classification label. Validates message existence
before writing. Supports both uuid (preferred) and legacy source_path+ordinal
fallback. Re-annotating the same (source_path, ordinal, kind) replaces the label.`,
		Args: func(cmd *cobra.Command, args []string) error {
			return validateCommandBeforeStartup(cmd, args, func(_ *cobra.Command, args []string) error {
				if len(args) > 0 {
					return fmt.Errorf("unexpected positional argument %q", args[0])
				}
				return nil
			}, func() error {
				if cmd.Flags().Changed("ordinal") && ordinal < 0 {
					return fmt.Errorf("--ordinal must be non-negative when supplied")
				}
				return validateAnnotateRequest(uuid, path, ordinal, kind, label)
			})
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			cfg, err := startupResultFrom(cmd).requireConfig()
			if err != nil {
				return err
			}
			return runAnnotate(cmd.Context(), stdout, stderr, cfg, uuid, path, ordinal, kind, label, cmd.Flags().Changed("ordinal"))
		},
	}

	cmd.Flags().StringVar(&uuid, "uuid", "", "Message uuid (preferred identity)")
	cmd.Flags().StringVar(&path, "path", "", "Message source_path (legacy fallback)")
	cmd.Flags().IntVar(&ordinal, "ordinal", -1, "Message ordinal (legacy fallback; with --path)")
	cmd.Flags().StringVar(&kind, "kind", "", "Annotation kind (required; e.g., 'correction')")
	cmd.Flags().StringVar(&label, "label", "", "Annotation label (free-form; required)")

	cmd.MarkFlagRequired("kind")
	cmd.MarkFlagRequired("label")

	return cmd
}

func validateAnnotateRequest(uuid, path string, ordinal int, kind, label string) error {
	if uuid == "" && (path == "" || ordinal < 0) {
		return fmt.Errorf("must provide either --uuid or both --path and --ordinal")
	}
	if kind == "" || label == "" {
		return fmt.Errorf("--kind and --label are required")
	}
	return nil
}

func runAnnotate(ctx context.Context, stdout, stderr io.Writer, cfg *config.Config,
	uuid, path string, ordinal int, kind, label string, ordinalProvided bool) error {
	var selectedOrdinal *int
	if ordinalProvided {
		selectedOrdinal = &ordinal
	}
	if err := annotateIndex(ctx, cfg, uuid, path, selectedOrdinal, kind, label); err != nil {
		var diagnostic indexDiagnosticError
		if errors.As(err, &diagnostic) {
			return refuseIndex(stdout, stderr, diagnostic.diagnostic, outputText)
		}
		return err
	}

	if uuid != "" {
		if err := writeOutput(stdout, "Annotated %s as %s=%s\n", uuid, kind, label); err != nil {
			return err
		}
	} else {
		if err := writeOutput(stdout, "Annotated %s:%d as %s=%s\n", path, ordinal, kind, label); err != nil {
			return err
		}
	}

	return nil
}

func validateAnnotation(uuid, path string, ordinal *int, kind, label string) error {
	n := -1
	if ordinal != nil {
		n = *ordinal
		if n < 0 {
			return fmt.Errorf("--ordinal must be non-negative when supplied")
		}
	}
	return validateAnnotateRequest(uuid, path, n, kind, label)
}

func annotateIndex(ctx context.Context, cfg *config.Config, uuid, path string, ordinal *int, kind, label string) (retErr error) {
	if err := validateAnnotation(uuid, path, ordinal, kind, label); err != nil {
		return err
	}
	db, diag, err := prepareIndex(ctx, cfg, indexMutation)
	if db != nil {
		defer func() { retErr = closeIndexDB(db, retErr) }()
	}
	if diag != nil {
		return indexDiagnosticError{diagnostic: *diag, cause: err}
	}
	if err != nil {
		return fmt.Errorf("prepare index: %w", err)
	}
	if err := db.UpsertAnnotationContext(ctx, uuid, path, ordinal, kind, label); err != nil {
		return fmt.Errorf("upsert annotation: %w", err)
	}
	return nil
}
