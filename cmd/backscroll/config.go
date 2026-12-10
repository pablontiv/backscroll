package main

import (
	"encoding/json"
	"fmt"
	"io"

	"github.com/spf13/cobra"

	"github.com/pablontiv/backscroll/internal/config"
)

func newConfigCmd(stdout, stderr io.Writer) *cobra.Command {
	var jsonFormat bool

	cmd := &cobra.Command{
		Use:          "config",
		Args:         cobra.NoArgs,
		Short:        "Show effective configuration and input manifests",
		SilenceUsage: true,
		Long: `This command accepts no positional operands.

Config displays the effective configuration, including:
- Database path
- Session directories
- Active inputs (from declarative manifest or legacy session_dirs)
- Input format and discovery rules

Use --json to output as JSON.`,
		RunE: func(cmd *cobra.Command, args []string) error {
			startup := startupResultFrom(cmd)
			cfg, err := startup.requireConfig()
			if err != nil {
				return err
			}
			return runConfig(stdout, stderr, cfg, startup.inputs, invocationOutputMode(cmd))
		},
	}

	cmd.Flags().BoolVar(&jsonFormat, "json", false, "Output as JSON")

	return cmd
}

func runConfig(stdout, stderr io.Writer, cfg *config.Config, snapshot *inputSnapshot, output outputMode) error {
	if snapshot == nil {
		return fmt.Errorf("startup input snapshot unavailable")
	}
	if output == outputJSON {
		data, err := configPayload(cfg, snapshot)
		if err != nil {
			return err
		}
		if err := json.NewEncoder(stdout).Encode(data); err != nil {
			return fmt.Errorf("encode JSON: %w", err)
		}
	} else {
		defs, mode := cloneInputDefinitions(snapshot.definitions), snapshot.mode
		if err := writeOutput(stdout, "Backscroll Configuration\n"); err != nil {
			return err
		}
		if err := writeOutput(stdout, "========================\n\n"); err != nil {
			return err
		}

		if err := writeOutput(stdout, "Database:\n"); err != nil {
			return err
		}
		if err := writeOutput(stdout, "  Path: %s\n\n", cfg.DatabasePath); err != nil {
			return err
		}

		if err := writeOutput(stdout, "Session Directories:\n"); err != nil {
			return err
		}
		for _, dir := range cfg.SessionDirs {
			if err := writeOutput(stdout, "  - %s\n", dir); err != nil {
				return err
			}
		}

		if err := writeOutput(stdout, "\nInputs (%s):\n", mode); err != nil {
			return err
		}
		for _, def := range defs {
			if err := writeOutput(stdout, "  id:      %s\n", def.ID); err != nil {
				return err
			}
			if err := writeOutput(stdout, "  format:  %s\n", def.Decode.Format); err != nil {
				return err
			}
			if err := writeOutput(stdout, "  include: %v\n", def.Discover.Include); err != nil {
				return err
			}
			if err := writeOutput(stdout, "  exclude: %v\n", def.Discover.Exclude); err != nil {
				return err
			}
			if _, err := fmt.Fprintln(stdout); err != nil {
				return fmt.Errorf("write output: %w", err)
			}
		}
	}

	return nil
}

func configPayload(cfg *config.Config, snapshot *inputSnapshot) (map[string]any, error) {
	if snapshot == nil {
		return nil, fmt.Errorf("startup input snapshot unavailable")
	}
	defs := cloneInputDefinitions(snapshot.definitions)
	manifest := make([]map[string]any, len(defs))
	for i, def := range defs {
		manifest[i] = map[string]any{
			"id": def.ID, "format": def.Decode.Format,
			"include": def.Discover.Include, "exclude": def.Discover.Exclude,
		}
	}
	return map[string]any{
		"database":     map[string]any{"path": cfg.DatabasePath},
		"session_dirs": cfg.SessionDirs,
		"inputs":       map[string]any{"mode": snapshot.mode.String(), "count": len(defs), "manifest": manifest},
	}, nil
}
