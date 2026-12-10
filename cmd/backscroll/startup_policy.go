package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/pablontiv/backscroll/internal/compat"
	"github.com/pablontiv/backscroll/internal/config"
	"github.com/pablontiv/backscroll/internal/input_config"
	"github.com/pablontiv/backscroll/internal/projects"
	"github.com/pablontiv/backscroll/internal/recovery"
	"github.com/spf13/cobra"
)

type startupPolicyFunc func(context.Context, io.Writer, startupCommandClass) startupResult

type startupStage string

const (
	startupStageUnknown         startupStage = "unknown"
	startupStageInputDir        startupStage = "input_dir"
	startupStageLegacySource    startupStage = "legacy_source"
	startupStageProjectRegistry startupStage = "project_registry"
	startupStageConfigLoad      startupStage = "config_load"
	startupStageActiveManifest  startupStage = "active_manifest"
	startupStageSyncLock        startupStage = "sync_lock"
	startupStageIndexPrepare    startupStage = "index_prepare"
	startupStageStartupSync     startupStage = "startup_sync"
)

type startupFailure struct {
	Stage       startupStage
	Cause       error
	Diagnostic  compat.Diagnostic
	Recoverable bool
}

func (f *startupFailure) Error() string {
	if f == nil {
		return "startup failure"
	}
	stage := f.Stage
	if stage == "" {
		stage = startupStageUnknown
	}
	var rendered []string
	if f.Diagnostic.Code != "" || strings.TrimSpace(f.Diagnostic.Summary) != "" {
		rendered = append(rendered, fmt.Sprintf("diagnostic %s: %s", f.Diagnostic.Code, strings.TrimSpace(f.Diagnostic.Summary)))
	}
	if len(f.Diagnostic.Continuation) > 0 {
		rendered = append(rendered, fmt.Sprintf("continuation: %s", strings.Join(f.Diagnostic.Continuation, " ")))
	}
	if f.Cause != nil {
		rendered = append(rendered, f.Cause.Error())
	}
	if len(rendered) == 0 {
		rendered = append(rendered, "startup failed")
	}
	return fmt.Sprintf("startup %s failed: %s", stage, strings.Join(rendered, ": "))
}

func (f *startupFailure) Unwrap() error {
	if f == nil {
		return nil
	}
	return f.Cause
}

func (f *startupFailure) renderedDiagnostic() compat.Diagnostic {
	d := f.Diagnostic
	if !f.Recoverable {
		d.Continuation = nil
	}
	return d
}

type startupLease interface {
	Release() error
}

type startupWarning struct {
	Code    compat.Code
	Summary string
}

type startupResult struct {
	Config  *config.Config
	inputs  *inputSnapshot
	Failure *startupFailure
	Warning *startupWarning
	Lease   startupLease
	timing  startupPhaseTiming
}

func (r startupResult) startupFailure() *startupFailure {
	return r.Failure
}

// requireConfig reads the invocation's prepared config without resolving it again.
// Recovery keeps its separate fallback when no startup config is available.
func (r startupResult) requireConfig() (*config.Config, error) {
	if r.Config == nil {
		return nil, fmt.Errorf("startup configuration unavailable")
	}
	return r.Config, nil
}

func (r startupResult) release(retErr error) error {
	if r.Lease == nil {
		return retErr
	}
	if releaseErr := r.Lease.Release(); releaseErr != nil {
		return errors.Join(retErr, fmt.Errorf("release startup lock: %w", releaseErr))
	}
	return retErr
}

type startupContextKey struct{}

func startupResultFrom(cmd *cobra.Command) startupResult {
	result, _ := cmd.Context().Value(startupContextKey{}).(startupResult)
	return result
}

func (c *startupCoordinator) defaultStartupPolicy(ctx context.Context, progress io.Writer, class startupCommandClass) (result startupResult) {
	if c.syncService.diagnostics {
		report := c.syncService.newDiagnostics()
		report.policyOwned = true
		ctx = context.WithValue(ctx, startupDiagnosticsContextKey{}, report)
		defer func() {
			// Successful remediation transfers this same finalizer to its handler,
			// which extends the interval through recovery and post-install sync.
			if class != startupRemediation || result.Failure != nil || result.timing.report != report {
				report.render(startupDiagnosticsWriter(ctx, progress))
			}
		}()
	}
	checked := c.preflight(ctx)
	if checked.Failure != nil {
		return checked
	}
	ctx = context.WithValue(ctx, inputSnapshotKey{}, checked.inputs)
	result = c.coordinate(ctx, checked.Config, progress, class)
	result.inputs = checked.inputs
	return result
}

func (c *startupCoordinator) preflight(ctx context.Context) startupResult {
	if err := ctx.Err(); err != nil {
		return startupResult{Failure: &startupFailure{Stage: startupStageInputDir, Cause: err, Diagnostic: compat.Diagnostic{Code: compat.CodeMigrationFailed, Summary: err.Error()}}}
	}
	inputsDir, err := input_config.InputsDir()
	if err != nil {
		cause := fmt.Errorf("resolve inputs directory: %w", err)
		return startupResult{Failure: &startupFailure{Stage: startupStageInputDir, Cause: cause, Diagnostic: compat.Diagnostic{Code: compat.CodeMigrationFailed, Summary: cause.Error()}}}
	}
	cfg, err := config.LoadValidated(inputsDir)
	if err != nil {
		stage := startupStageConfigLoad
		var legacyErr *config.LegacySourcesError
		if errors.As(err, &legacyErr) {
			stage = startupStageLegacySource
		}
		return startupResult{Failure: &startupFailure{Stage: stage, Cause: err, Diagnostic: compat.Diagnostic{Code: compat.CodeMigrationFailed, Summary: err.Error()}}}
	}
	if _, err := projects.LoadGlobalRegistry(); err != nil {
		return startupResult{Config: cfg, Failure: &startupFailure{Stage: startupStageProjectRegistry, Cause: err, Diagnostic: compat.Diagnostic{Code: compat.CodeMigrationFailed, Summary: err.Error()}}}
	}
	snapshot, err := c.syncService.resolveInputSnapshot(cfg)
	if err != nil {
		cause := fmt.Errorf("validate active inputs: %w", err)
		return startupResult{Config: cfg, Failure: &startupFailure{Stage: startupStageActiveManifest, Cause: cause, Diagnostic: compat.Diagnostic{Code: compat.CodeMigrationFailed, Summary: cause.Error()}}}
	}
	if err := ctx.Err(); err != nil {
		return startupResult{Config: cfg, Failure: &startupFailure{Stage: startupStageActiveManifest, Cause: err, Diagnostic: compat.Diagnostic{Code: compat.CodeMigrationFailed, Summary: err.Error()}}}
	}
	return startupResult{Config: cfg, inputs: snapshot}
}

func validateCommandBeforeStartup(cmd *cobra.Command, args []string, positional cobra.PositionalArgs, semantic func() error) error {
	if positional != nil {
		if err := positional(cmd, args); err != nil {
			return err
		}
	}
	if err := validateRequiredFlagsAndGroups(cmd); err != nil {
		return err
	}
	if semantic != nil {
		return semantic()
	}
	return nil
}

func validateRequiredFlagsAndGroups(cmd *cobra.Command) error {
	if err := cmd.ValidateRequiredFlags(); err != nil {
		return err
	}
	if _, err := resolveOutputMode(commandBoolFlag(cmd, "json"), commandBoolFlag(cmd, "robot")); err != nil {
		return err
	}
	return cmd.ValidateFlagGroups()
}

func buildRootCmd(stdout, stderr io.Writer) *cobra.Command {
	return buildRootCmdWithDependencies(stdout, stderr, nil, nil, nil)
}

func buildRootCmdWithCoordinator(stdout, stderr io.Writer, coordinator *startupCoordinator) *cobra.Command {
	if coordinator == nil {
		coordinator = newStartupCoordinator()
	} else if coordinator.syncService == nil {
		coordinator.syncService = newStartupSyncService()
	}
	return buildRootCmdWithDependencies(stdout, stderr, coordinator.defaultStartupPolicy, coordinator.syncService, recovery.Execute)
}

func buildRootCmdWithDependencies(stdout, stderr io.Writer, policy startupPolicyFunc, syncService *startupSyncService, execute func(context.Context, recovery.Options) (recovery.Report, error), rebuildRunners ...*rebuildRunner) *cobra.Command {
	if syncService == nil {
		syncService = newStartupSyncService()
	}
	if policy == nil {
		policy = newStartupCoordinatorWithSyncService(syncService).defaultStartupPolicy
	}
	if execute == nil {
		execute = recovery.Execute
	}
	var rebuild *rebuildRunner
	if len(rebuildRunners) > 0 {
		rebuild = rebuildRunners[0]
	}
	if rebuild == nil {
		rebuild = newRebuildRunner(nil)
	}

	root := &cobra.Command{
		Use:           "backscroll",
		Short:         "A permanent, searchable record of your coding-agent sessions",
		SilenceErrors: true,
		Long: `Backscroll turns your coding-agent sessions into a permanent, searchable
record of what happened. It indexes Claude Code, Pi and OpenCode sessions into
SQLite and keeps them after the session files expire.

Prose and tool activity are indexed separately — a Porter-stemmed FTS5 index for
conversation, a trigram index for commands, paths and errors — and an unfiltered
query merges both by rank position (RRF).`,
		Version: version,
		PersistentPreRunE: func(cmd *cobra.Command, args []string) error {
			if err := validateRequiredFlagsAndGroups(cmd); err != nil {
				return err
			}
			if err := selectInvocationOutputMode(cmd); err != nil {
				return err
			}
			class, _ := startupCommandClassFor(cmd)
			if class == startupBypass || class == startupRequestRead {
				return nil
			}
			ctx := cmd.Context()
			ctx = context.WithValue(ctx, startupWarningWriterKey{}, stderr)
			if syncService.diagnostics {
				ctx = context.WithValue(ctx, startupDiagnosticsWriterKey{}, stderr)
			}
			result := policy(ctx, startupProgressWriter(cmd, stderr), class)
			ctx = context.WithValue(cmd.Context(), startupContextKey{}, result)
			if result.inputs != nil {
				ctx = context.WithValue(ctx, inputSnapshotKey{}, result.inputs)
			}
			cmd.SetContext(ctx)
			if result.Warning != nil {
				if _, err := fmt.Fprintf(stderr, "warning: %s: %s\n", result.Warning.Code, result.Warning.Summary); err != nil {
					return result.release(err)
				}
			}
			failure := result.startupFailure()
			if failure == nil {
				return nil
			}
			failureErr := result.release(failure)
			if failure.Diagnostic.Code != "" || strings.TrimSpace(failure.Diagnostic.Summary) != "" {
				return refuseIndexWithCause(stdout, stderr, failure.renderedDiagnostic(), failureErr, invocationOutputMode(cmd))
			}
			return failureErr
		},
	}
	root.SetOut(stdout)
	root.SetErr(stderr)
	root.Flags().Bool("skill", false, "Print the authoritative Backscroll skill payload")

	registerStartupCommand(root, startupSnapshotRead, newSearchCmd(stdout, stderr))
	registerStartupCommand(root, startupSnapshotRead, newContextCmd(stdout, stderr))
	registerStartupCommand(root, startupSnapshotRead, newListCmd(stdout, stderr))
	registerStartupCommand(root, startupSnapshotRead, newPatternsCmd(stdout, stderr))
	registerStartupCommand(root, startupMutation, newRebuildCmd(stdout, stderr, rebuild))
	registerStartupCommand(root, startupSnapshotRead, newValidateCmd(stdout, stderr))
	registerStartupCommand(root, startupSnapshotRead, newStatusCmd(stdout, stderr))
	registerStartupCommand(root, startupMetadataRead, newConfigCmd(stdout, stderr))
	registerStartupCommand(root, startupMutation, newAnnotateCmd(stdout, stderr))
	registerStartupCommand(root, startupRemediation, newRecoverCmd(stdout, stderr, syncService, execute))
	registerStartupCommand(root, startupBypass, newSkillCmd(stdout))
	registerStartupCommand(root, startupBypass, newPresetsCmd(stdout))
	registerStartupCommand(root, startupRequestRead, newServeCmd(stdout, stderr, policy, newStartupCoordinatorWithSyncService(syncService)))

	return root
}

func startupProgressWriter(cmd *cobra.Command, stderr io.Writer) io.Writer {
	if invocationOutputMode(cmd) != outputText {
		return io.Discard
	}
	return stderr
}

func commandBoolFlag(cmd *cobra.Command, name string) bool {
	flag := cmd.Flag(name)
	if flag == nil {
		return false
	}
	return flag.Value.String() == "true"
}
