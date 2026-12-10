package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

// livingCLIContractDocs is the explicit current user/operator documentation
// boundary. Historical records under docs/roadmap, docs/superpowers,
// docs/research, docs/eval/corrections-labeling-*.md, docs/backlog.md, and
// docs/intention-agentic-input-definitions.md are intentionally excluded: they
// preserve decisions, evaluations, or planned surfaces from earlier releases.
var livingCLIContractDocs = []string{
	"README.md",
	"docs/audit-integration.md",
	"docs/configuration.md",
	"docs/context.md",
	"docs/eval/README.md",
	"docs/eval/corrections-calibration.md",
	"docs/input-contract.md",
	"docs/patterns.md",
	"docs/read.md",
	"docs/search.md",
	"docs/sync.md",
}

func TestBackscrollSkillContractAcceptsCurrentCLIForms(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		"backscroll --version",
		"backscroll --help",
		"backscroll search --help",
		"command -v backscroll >/dev/null",
		`backscroll search --text "$QUERY" --all-projects --source-path "$SOURCE_PATH" --robot --fields minimal --max-tokens 4000`,
		`backscroll context --uuid "$UUID" --before 5 --after 5 --json --max-tokens 2000`,
		`backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL" --before 0 --after 50 --robot --max-tokens 16384`,
		"backscroll list --all-projects --limit 10 --json",
		"backscroll patterns --kind corrections --origin human --pending --batch 50 --robot",
		`backscroll annotate --uuid "$UUID" --kind correction --label "$LABEL"`,
		`backscroll annotate --path "$SOURCE_PATH" --ordinal "$ORDINAL" --kind correction --label "$LABEL"`,
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-valid.md", content)
	if len(violations) > 0 {
		t.Fatalf("expected current CLI forms to pass, got violations:\n%s", formatSkillContractViolations(violations))
	}
}

func TestBackscrollSkillContractAcceptsContextForms(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		`backscroll context --uuid "$UUID" --before 5 --after 5 --json --max-tokens 2000`,
		`backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL" --before 0 --after 50 --robot --max-tokens 16384`,
		`backscroll context --help`,
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-context-valid.md", content)
	if len(violations) > 0 {
		t.Fatalf("expected current context forms to pass, got violations:\n%s", formatSkillContractViolations(violations))
	}
}

func TestBackscrollSkillContractRejectsUnknownCommands(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		"backscroll sync",
		"backscroll events query id",
		"backscroll version",
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-unknown-commands.md", content)
	assertSkillContractViolations(t, violations,
		"synthetic-unknown-commands.md:1: unknown backscroll command \"sync\"",
		"synthetic-unknown-commands.md:2: unknown backscroll command \"events\"",
		"synthetic-unknown-commands.md:3: unknown backscroll command \"version\"",
	)
}

func TestBackscrollSkillContractRejectsUnknownFlags(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := "backscroll search term --input claude"

	violations := validateSkillMarkdown(root, "synthetic-unknown-flags.md", content)
	assertSkillContractViolations(t, violations,
		"synthetic-unknown-flags.md:1: unknown flag --input for backscroll search",
	)
}

func TestBackscrollSkillContractRequiresSearchQueryText(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		`backscroll search --source-path "*/session.jsonl" --all-projects --json`,
		`backscroll search --source-path "*/session.jsonl" --text --all-projects --json`,
		`backscroll search --all-projects --limit 5`,
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-queryless-search.md", content)
	assertSkillContractViolations(t, violations,
		"synthetic-queryless-search.md:1: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-queryless-search.md:2: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-queryless-search.md:3: search invocation lacks query text (use --text <query> or positional query)",
	)
}

func TestBackscrollSkillContractAcceptsSearchQueryText(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		`backscroll search "artifact literal" --source-path "*/session.jsonl" --all-projects --json`,
		`backscroll search --text "$QUERY" --source-path "$SOURCE_PATH" --robot --fields full`,
		`backscroll search --source-path "*/session.jsonl" --text "artifact literal" --limit 5`,
		`backscroll search --text=2>out.txt --all-projects`,
		`backscroll search "artifact literal">out.txt --all-projects`,
		`backscroll search --help`,
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-search-with-query.md", content)
	if len(violations) > 0 {
		t.Fatalf("expected search invocations with query text to pass, got violations:\n%s", formatSkillContractViolations(violations))
	}
}

func TestBackscrollSkillContractAcceptsInlineValueFlagsBeforePositionalQuery(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		`backscroll search --source-path="*/session.jsonl" --all-projects "artifact literal"`,
		`backscroll search --project=backscroll --limit=5 "migration plan" --json`,
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-inline-flags-with-query.md", content)
	if len(violations) > 0 {
		t.Fatalf("expected inline-value flags with positional query to pass, got violations:\n%s", formatSkillContractViolations(violations))
	}
}

func TestBackscrollSkillContractAcceptsQuotedMetacharSearchQueryText(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		`backscroll search ";" --all-projects`,
		`backscroll search ">" --all-projects`,
		`backscroll search "2>err" --all-projects`,
		`backscroll search "\\" --all-projects`,
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-search-quoted-metachar-query.md", content)
	if len(violations) > 0 {
		t.Fatalf("expected quoted shell metachar query tokens to pass, got violations:\n%s", formatSkillContractViolations(violations))
	}
}

func TestBackscrollSkillContractRejectsSearchNonQueryTokens(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		`backscroll search --source-path "*/session.jsonl" ; echo no-query`,
		`backscroll search --source-path "*/session.jsonl" > out.txt`,
		`backscroll search --source-path "*/session.jsonl" >> out.txt`,
		`backscroll search --source-path "*/session.jsonl" < in.txt`,
		`backscroll search --source-path "*/session.jsonl" 2>err.txt`,
		`backscroll search --source-path "*/session.jsonl" 2>&1`,
		`backscroll search --source-path "*/session.jsonl" &`,
		`backscroll search --source-path "*/session.jsonl" <<< marker`,
		`backscroll search --source-path "*/session.jsonl" \`,
		`backscroll search --source-path "*/session.jsonl" ''>out.txt`,
		`backscroll search "" --all-projects`,
		`backscroll search --text= --all-projects`,
		`backscroll search --all-projects --limit 5`,
		`backscroll search --source-path="*/session.jsonl" --all-projects`,
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-search-non-query-tokens.md", content)
	assertSkillContractViolations(t, violations,
		"synthetic-search-non-query-tokens.md:1: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:2: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:3: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:4: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:5: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:6: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:7: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:8: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:9: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:10: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:11: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:12: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:13: search invocation lacks query text (use --text <query> or positional query)",
		"synthetic-search-non-query-tokens.md:14: search invocation lacks query text (use --text <query> or positional query)",
	)
}

func TestBackscrollSkillContractReadNarrativeLiteralPassesButInvocationsFail(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)

	narrative := "The literal `backscroll read` names the removed command in narrative prose."
	violations := validateSkillMarkdown(root, "synthetic-read-narrative.md", narrative)
	if len(violations) > 0 {
		t.Fatalf("expected narrative inline literal to pass full validator, got violations:\n%s", formatSkillContractViolations(violations))
	}

	imperativeInline := strings.Join([]string{
		"Run `backscroll read` now.",
		"Use `backscroll read` for this file.",
	}, "\n")
	violations = validateSkillMarkdown(root, "synthetic-read-inline-imperative.md", imperativeInline)
	assertSkillContractViolations(t, violations,
		"synthetic-read-inline-imperative.md:1: unknown backscroll command \"read\"",
		"synthetic-read-inline-imperative.md:2: unknown backscroll command \"read\"",
	)

	descriptorImperative := strings.Join([]string{
		"Please run the literal `backscroll read` removed command.",
		"You must use the removed command `backscroll read`.",
		"Operators should execute the deprecated command `backscroll read`.",
		"Try to invoke the literal `backscroll read` in the historical narrative.",
		"Reference `backscroll read` when checking an old transcript.",
		"You may mention `backscroll read` in migration notes.",
		"Operators can cite `backscroll read` in examples.",
		"The guide will include `backscroll read` as history.",
		"Reviewers need `backscroll read` for this case.",
	}, "\n")
	violations = validateSkillMarkdown(root, "synthetic-read-descriptor-imperative.md", descriptorImperative)
	assertSkillContractViolations(t, violations,
		"synthetic-read-descriptor-imperative.md:1: unknown backscroll command \"read\"",
		"synthetic-read-descriptor-imperative.md:2: unknown backscroll command \"read\"",
		"synthetic-read-descriptor-imperative.md:3: unknown backscroll command \"read\"",
		"synthetic-read-descriptor-imperative.md:4: unknown backscroll command \"read\"",
		"synthetic-read-descriptor-imperative.md:5: unknown backscroll command \"read\"",
		"synthetic-read-descriptor-imperative.md:6: unknown backscroll command \"read\"",
		"synthetic-read-descriptor-imperative.md:7: unknown backscroll command \"read\"",
		"synthetic-read-descriptor-imperative.md:8: unknown backscroll command \"read\"",
		"synthetic-read-descriptor-imperative.md:9: unknown backscroll command \"read\"",
	)

	changedClause := strings.Join([]string{
		"The literal `backscroll read` names the removed command in narrative prose, but keep it in mind.",
		"The literal `backscroll read` names the removed command in historical prose.",
		"The literal `backscroll read` names a removed command in narrative prose.",
	}, "\n")
	violations = validateSkillMarkdown(root, "synthetic-read-changed-clause.md", changedClause)
	assertSkillContractViolations(t, violations,
		"synthetic-read-changed-clause.md:1: unknown backscroll command \"read\"",
		"synthetic-read-changed-clause.md:2: unknown backscroll command \"read\"",
		"synthetic-read-changed-clause.md:3: unknown backscroll command \"read\"",
	)

	multipleSpans := "The literal `backscroll read` names the removed command in narrative prose, while `backscroll read` remains removed."
	violations = validateSkillMarkdown(root, "synthetic-read-multiple-spans.md", multipleSpans)
	assertSkillContractViolations(t, violations,
		"synthetic-read-multiple-spans.md:1: unknown backscroll command \"read\"",
	)

	content := strings.Join([]string{
		"backscroll read",
		"backscroll read /tmp/session.jsonl",
		"Run `backscroll read /tmp/session.jsonl` now.",
	}, "\n")
	violations = validateSkillMarkdown(root, "synthetic-read-invocations.md", content)
	assertSkillContractViolations(t, violations,
		"synthetic-read-invocations.md:1: unknown backscroll command \"read\"",
		"synthetic-read-invocations.md:2: unknown backscroll command \"read\"",
		"synthetic-read-invocations.md:3: unknown backscroll command \"read\"",
	)

	if !containsBackscrollReadInvocation(content) {
		t.Fatal("expected actual backscroll read invocation with argument to be detected")
	}
	if containsBackscrollReadInvocation(narrative) {
		t.Fatal("narrative literal backscroll read mention must not be treated as an invocation")
	}
	if !containsBackscrollReadInvocation(imperativeInline) {
		t.Fatal("imperative inline backscroll read mention must be treated as a removed-command invocation")
	}
	if !containsBackscrollReadInvocation(descriptorImperative) {
		t.Fatal("descriptor plus imperative backscroll read mention must be treated as a removed-command invocation")
	}
}

func TestBackscrollSkillContractRejectsBareSubcommands(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		"patterns --kind templates",
		"`annotate --uuid u --kind correction --label x`",
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-bare-subcommands.md", content)
	assertSkillContractViolations(t, violations,
		"synthetic-bare-subcommands.md:1: bare backscroll subcommand \"patterns\"; prefix with backscroll",
		"synthetic-bare-subcommands.md:2: bare backscroll subcommand \"annotate\"; prefix with backscroll",
	)
}

func TestBackscrollSkillContractAcceptsNarrativeCommandMentions(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := strings.Join([]string{
		"That answers a question `search` cannot.",
		"`search` retrieves while `patterns` computes a census.",
		"backscroll computes complete, reproducible censuses for an agent.",
		"`--json` is available on `search`, `list`, and `status`.",
		"config directory before running a query command.",
		"`backscroll list` does not support `--source-path`.",
	}, "\n")

	violations := validateSkillMarkdown(root, "synthetic-narrative.md", content)
	if len(violations) > 0 {
		t.Fatalf("expected narrative command mentions to pass, got violations:\n%s", formatSkillContractViolations(violations))
	}
}

func TestBackscrollSkillContractRejectsStaleAutoupdateOptOut(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	content := "BACKSCROLL_AUTOUPDATE_DISABLE=1 backscroll status"

	violations := validateSkillMarkdown(root, "synthetic-stale-autoupdate.md", content)
	assertSkillContractViolations(t, violations,
		"synthetic-stale-autoupdate.md:1: stale autoupdate opt-out BACKSCROLL_AUTOUPDATE_DISABLE is not supported",
	)
}

func TestBackscrollSkillPayloadCommandsMatchCLI(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	violations := validateSkillMarkdown(root, "cmd/backscroll/backscroll_skill.md", embeddedBackscrollSkill)
	if len(violations) > 0 {
		t.Fatalf("documented backscroll commands must match the Cobra CLI:\n%s", formatSkillContractViolations(violations))
	}
}

func TestBackscrollSkillPayloadCoversMCPCatalog(t *testing.T) {
	var out bytes.Buffer
	root := buildRootCmd(&out, io.Discard)
	root.SetIn(strings.NewReader(mcpFrame("tools/list", "", "") + "\n"))
	if err := executeRoot(t.Context(), root, []string{"serve", "--stdio"}); err != nil {
		t.Fatal(err)
	}
	tools := decodeMap(t, out.String())["result"].(map[string]any)["tools"].([]any)
	documented := map[string]bool{}
	for _, line := range strings.Split(embeddedBackscrollSkill, "\n") {
		if rest, ok := strings.CutPrefix(line, "| `backscroll_"); ok {
			name, _, _ := strings.Cut(rest, "`")
			name = "backscroll_" + name
			if documented[name] {
				t.Errorf("duplicate MCP tool in skill mapping: %s", name)
			}
			documented[name] = true
		}
	}
	for _, tool := range tools {
		name := tool.(map[string]any)["name"].(string)
		if !documented[name] {
			t.Errorf("skill mapping missing MCP tool %s", name)
		}
		delete(documented, name)
	}
	for name := range documented {
		t.Errorf("skill mapping documents unknown MCP tool %s", name)
	}
}

func TestBackscrollSkillPayloadMCPExamplesPassArgumentValidation(t *testing.T) {
	// Stop at startup so examples may use placeholder identities and paths
	// without touching the real index or running any mutations.
	validated := errors.New("arguments validated")
	policy := func(context.Context, io.Writer, startupCommandClass) startupResult {
		return startupResult{Failure: &startupFailure{Cause: validated}}
	}
	catalog := mcpCatalog(policy, io.Discard, nil)
	seen := map[string]int{}
	for _, line := range strings.Split(embeddedBackscrollSkill, "\n") {
		name, args, _ := strings.Cut(line, " ")
		if !strings.HasPrefix(name, "backscroll_") {
			continue
		}
		seen[name]++
		found := false
		for _, tool := range catalog {
			if tool.Name == name {
				found = true
				if _, err := tool.Call(t.Context(), []byte(args)); !errors.Is(err, validated) {
					t.Errorf("%s: example rejected before startup: %v", line, err)
				}
				break
			}
		}
		if !found {
			t.Errorf("unknown MCP example: %s", line)
		}
	}
	for name, minimum := range map[string]int{"backscroll_search": 3, "backscroll_context": 2} {
		if seen[name] < minimum {
			t.Errorf("%s: got %d examples, want at least %d", name, seen[name], minimum)
		}
	}
}

func TestBackscrollSkillAllowsHostToolSelectionAndPreservesRecallTriggers(t *testing.T) {
	shimPath, shim := readTrackedSkillMarkdown(t, "internal/skillinstall/assets/SKILL.md")
	for path, content := range map[string]string{shimPath: shim, "cmd/backscroll/backscroll_skill.md": embeddedBackscrollSkill} {
		t.Run(path, func(t *testing.T) {
			_, rest, _ := strings.Cut(content, "---\n")
			frontmatter, _, ok := strings.Cut(rest, "\n---\n")
			if !ok || strings.Contains(frontmatter, "allowed-tools") {
				t.Fatal("skill frontmatter must not narrow the host's tool permissions")
			}
			for _, trigger := range []string{
				"feature, bug, test, refactor, or decision", "sesiones anteriores", "ya lo hicimos", "qué decidimos",
				"Claude Code", "Pi", "OMP", "OpenCode", "Codex CLI", "Antigravity (agy)",
			} {
				if !strings.Contains(frontmatter, trigger) {
					t.Errorf("discovery description missing %q", trigger)
				}
			}
			for _, rule := range []string{
				"Prefer Backscroll MCP tools when", "MCP is unavailable", "all_projects: true", `content_type: "tool"`,
				"`uuid`", "`source_path`", "`ordinal`",
			} {
				if !strings.Contains(content, rule) {
					t.Errorf("missing dual-path retrieval guidance %q", rule)
				}
			}
		})
	}
}

func TestBackscrollLivingDocsMatchCLI(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	var violations []skillContractViolation
	for _, relativePath := range livingCLIContractDocs {
		path, content := readTrackedSkillMarkdown(t, relativePath)
		violations = append(violations, validateSkillMarkdown(root, path, content)...)
	}
	if len(violations) > 0 {
		t.Fatalf("living documentation commands must match the Cobra CLI:\n%s", formatSkillContractViolations(violations))
	}
}

func TestBackscrollSkillPayloadPreservesIndexedHistoryAndListScopeBoundaries(t *testing.T) {
	content := embeddedBackscrollSkill

	anchors := []string{
		"the source of indexed history",
		"`backscroll list` without an explicit scope uses the project inferred from the current working directory",
		"For global recovery or inventory, repeat with `backscroll list --all-projects`",
		"An empty list does not prove indexed history is absent or lost",
	}
	for _, anchor := range anchors {
		if !strings.Contains(content, anchor) {
			t.Errorf("missing retrieval-boundary guarantee %q", anchor)
		}
	}
}

func TestBackscrollSkillPayloadContainsSearchDiscipline(t *testing.T) {
	content := embeddedBackscrollSkill

	anchors := []string{
		"Search discipline (hard rules)",
		"Drill the top hit",
		"artifact's vocabulary",
		"failed invocation is a syntax problem",
		"Two empty searches prove nothing",
		"Raw-file boundary",
		"--source-path",
		"mandatory startup sync",
		"backscroll validate",
	}
	for _, anchor := range anchors {
		if !strings.Contains(content, anchor) {
			t.Errorf("missing search-discipline anchor %q", anchor)
		}
	}

	if strings.Contains(content, "--indexed-only") {
		t.Error("skill payload must not document removed --indexed-only flag")
	}
	if containsBackscrollReadInvocation(content) {
		t.Error("skill payload must not invoke removed backscroll read command")
	}

	rawBoundaryAnchors := []string{
		"cat",
		"jq",
		"Python",
		"filesystem session hunting",
		"not a normal retrieval fallback",
	}
	for _, anchor := range rawBoundaryAnchors {
		if !strings.Contains(content, anchor) {
			t.Errorf("missing raw-file boundary anchor %q", anchor)
		}
	}
}

func TestBackscrollContextModeCommandsMatchCLI(t *testing.T) {
	root := buildRootCmd(io.Discard, io.Discard)
	path, content := readTrackedSkillMarkdown(t, ".claude/skills/backscroll/ref-context-mode.md")

	violations := validateSkillMarkdown(root, path, content)
	if len(violations) > 0 {
		t.Fatalf("documented context-mode backscroll commands must match the Cobra CLI:\n%s", formatSkillContractViolations(violations))
	}

	if strings.Contains(content, "--input") {
		t.Error("context mode must not document removed --input flags")
	}
	assertSourceSessionOnlyOnSearch(t, content)
	assertExactContextOutputSections(t, content)
	if !strings.Contains(content, "main skill's search discipline") && !strings.Contains(content, "indexed boundary") {
		t.Error("context mode must point to the main search discipline or preserve the indexed boundary")
	}
}

func TestSearchToContextGuidanceUsesPublishedIdentity(t *testing.T) {
	artifacts := map[string]string{
		"cmd/backscroll/backscroll_skill.md": embeddedBackscrollSkill,
	}
	for _, relativePath := range []string{
		".claude/skills/backscroll/ref-context-mode.md",
		"docs/audit-integration.md",
		"docs/patterns.md",
	} {
		path, content := readTrackedSkillMarkdown(t, relativePath)
		artifacts[path] = content
	}

	for path, content := range artifacts {
		t.Run(path, func(t *testing.T) {
			for _, anchor := range []string{
				`backscroll context --uuid "$UUID"`,
				`backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL"`,
				"UUID",
				"null",
				"context_ambiguous",
			} {
				if !strings.Contains(content, anchor) {
					t.Errorf("search-to-context guidance missing %q", anchor)
				}
			}
			if strings.Contains(content, "<u>") {
				t.Error("guidance must use quoted shell variables instead of the unsafe <u> placeholder")
			}
			assertContextCommandsHaveNoRoleFilter(t, content)
		})
	}
}

func TestPatternsClassificationGuidanceHandlesEmptyLegacyUUID(t *testing.T) {
	artifacts := map[string]string{
		"cmd/backscroll/backscroll_skill.md": embeddedBackscrollSkill,
	}
	path, content := readTrackedSkillMarkdown(t, "docs/patterns.md")
	artifacts[path] = content

	for artifact, content := range artifacts {
		t.Run(artifact, func(t *testing.T) {
			for _, anchor := range []string{
				"A usable UUID is non-null and non-empty",
				`"UUID":""`,
				"result_N_uuid=",
				`if [ -n "${UUID:-}" ] && [ "$UUID" != "null" ]; then`,
				`backscroll context --uuid "$UUID"`,
				`backscroll context --source-path "$SOURCE_PATH" --ordinal "$ORDINAL"`,
				"exact published `source_path` plus `ordinal` from that same candidate",
			} {
				if !strings.Contains(content, anchor) {
					t.Errorf("patterns fallback guidance missing %q", anchor)
				}
			}
		})
	}
}

func TestBackscrollSkillPreservesCorrectionsAuditAndUnixConfigGuidance(t *testing.T) {
	for _, anchor := range []string{
		"backscroll patterns --kind corrections --origin human",
		"parser-backed",
		"contradictory proven origins",
		"Raw-file boundary",
	} {
		if !strings.Contains(embeddedBackscrollSkill, anchor) {
			t.Errorf("skill payload lost existing guidance %q", anchor)
		}
	}

	_, patterns := readTrackedSkillMarkdown(t, "docs/patterns.md")
	for _, anchor := range []string{"corrections — process-error candidates", "--origin human", "contradictory proven origins"} {
		if !strings.Contains(patterns, anchor) {
			t.Errorf("patterns documentation lost existing guidance %q", anchor)
		}
	}

	_, audit := readTrackedSkillMarkdown(t, "docs/audit-integration.md")
	for _, anchor := range []string{"complete message-level export", "Privacy and raw-content boundary"} {
		if !strings.Contains(audit, anchor) {
			t.Errorf("audit documentation lost existing boundary %q", anchor)
		}
	}
}

func assertContextCommandsHaveNoRoleFilter(t *testing.T, content string) {
	t.Helper()
	for _, line := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "backscroll context ") && strings.Contains(trimmed, "--role") {
			t.Errorf("context is positional and must not use a role filter: %q", trimmed)
		}
	}
}

func containsBackscrollReadInvocation(content string) bool {
	for _, line := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		if startsWithBackscrollRead(shellishFields(withoutInlineCodeSpans(line))) {
			return true
		}
		for _, span := range inlineCodeSpans(line) {
			if isNarrativeInlineLiteralBackscrollRead(line, span) {
				continue
			}
			if startsWithBackscrollRead(shellishFields(span)) {
				return true
			}
		}
	}
	return false
}

func startsWithBackscrollRead(tokens []string) bool {
	for i, token := range tokens {
		if token == "backscroll" && i+1 < len(tokens) && tokens[i+1] == "read" && isInvocationStart(tokens, i) {
			return true
		}
	}
	return false
}

func assertSourceSessionOnlyOnSearch(t *testing.T, content string) {
	t.Helper()
	found := false
	for _, line := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if !strings.Contains(trimmed, "--source session") {
			continue
		}
		found = true
		if !strings.HasPrefix(trimmed, "backscroll search ") {
			t.Errorf("--source session must be used only on backscroll search, got %q", trimmed)
		}
	}
	if !found {
		t.Error("context mode must include a session-only search with --source session")
	}
}

func assertExactContextOutputSections(t *testing.T, content string) {
	t.Helper()
	want := []string{
		"1. `Backscroll`: relevant sessions/documents and paths.",
		"2. `Rootline`: live records found, or `not available` with the skipped gate.",
		"3. `Gaps`: missing manifests, empty index, absent session-state, or schema/validation errors.",
	}
	lastIndex := -1
	for _, section := range want {
		if strings.Count(content, section) != 1 {
			t.Errorf("context mode must require exactly one output section line %q", section)
			continue
		}
		index := strings.Index(content, section)
		if index <= lastIndex {
			t.Errorf("context output section %q is out of order", section)
		}
		lastIndex = index
	}
}

func assertSkillContractViolations(t *testing.T, got []skillContractViolation, want ...string) {
	t.Helper()
	gotText := strings.TrimSpace(formatSkillContractViolations(got))
	wantText := strings.Join(want, "\n")
	if gotText != wantText {
		t.Fatalf("unexpected violations:\nwant:\n%s\n\ngot:\n%s", wantText, gotText)
	}
}

func readTrackedSkillMarkdown(t *testing.T, relativePath string) (string, string) {
	t.Helper()
	_, testFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatalf("resolve test source path")
	}
	repoRoot := filepath.Clean(filepath.Join(filepath.Dir(testFile), "..", ".."))
	content, err := os.ReadFile(filepath.Join(repoRoot, relativePath))
	if err != nil {
		t.Fatalf("read %s: %v", relativePath, err)
	}
	return relativePath, string(content)
}

type skillContractViolation struct {
	path    string
	line    int
	message string
}

func validateSkillMarkdown(root *cobra.Command, path, content string) []skillContractViolation {
	registeredSubcommands := backscrollSubcommands(root)
	var violations []skillContractViolation
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	for i, line := range lines {
		lineNumber := i + 1
		if strings.Contains(line, "BACKSCROLL_AUTOUPDATE_DISABLE") {
			violations = append(violations, skillContractViolation{
				path:    path,
				line:    lineNumber,
				message: "stale autoupdate opt-out BACKSCROLL_AUTOUPDATE_DISABLE is not supported",
			})
		}

		// This is intentionally not a general shell parser. We tokenize enough
		// Markdown code/prose to catch documented invocations without executing
		// anything. Inline spans are checked separately so surrounding prose flags
		// cannot be attributed to an inline command mention.
		prose := withoutInlineCodeSpans(line)
		violations = append(violations, validateBackscrollInvocations(root, path, lineNumber, prose)...)
		violations = append(violations, validateBareSubcommand(path, lineNumber, prose, registeredSubcommands)...)
		for _, span := range inlineCodeSpans(line) {
			if isNarrativeInlineLiteralBackscrollRead(line, span) {
				continue
			}
			violations = append(violations, validateBackscrollInvocations(root, path, lineNumber, span)...)
			violations = append(violations, validateBareSubcommand(path, lineNumber, span, registeredSubcommands)...)
		}
	}

	sort.Slice(violations, func(i, j int) bool {
		if violations[i].path != violations[j].path {
			return violations[i].path < violations[j].path
		}
		if violations[i].line != violations[j].line {
			return violations[i].line < violations[j].line
		}
		return violations[i].message < violations[j].message
	})
	return uniqueSkillContractViolations(violations)
}

const normalizedHistoricalBackscrollReadNarrative = "the literal `backscroll read` names the removed command in narrative prose."

func isNarrativeInlineLiteralBackscrollRead(line, span string) bool {
	if strings.TrimSpace(span) != "backscroll read" {
		return false
	}
	return normalizeHistoricalNarrativeLine(line) == normalizedHistoricalBackscrollReadNarrative
}

func normalizeHistoricalNarrativeLine(line string) string {
	return strings.Join(strings.Fields(strings.ToLower(strings.TrimSpace(line))), " ")
}

func validateBackscrollInvocations(root *cobra.Command, path string, lineNumber int, text string) []skillContractViolation {
	lexedTokens := shellishTokens(text)
	tokens := shellishTokenValues(lexedTokens)
	var violations []skillContractViolation
	for i, token := range tokens {
		if token != "backscroll" || isURLToken(token) || isCommandVBackscroll(tokens, i) || !isInvocationStart(tokens, i) {
			continue
		}

		argsTokens := invocationArgsTokens(lexedTokens[i+1:])
		args := shellishTokenValues(argsTokens)
		cmd := root
		cmdName := root.Name()
		consumed := 0
		if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
			child := findSubcommand(root, args[0])
			if child == nil {
				// General documentation also uses "backscroll" as the project name
				// in prose. Long, flag-free phrases are narrative, not shell snippets.
				if len(args) > 3 && len(longFlags(args)) == 0 {
					continue
				}
				violations = append(violations, skillContractViolation{
					path:    path,
					line:    lineNumber,
					message: fmt.Sprintf("unknown backscroll command %q", args[0]),
				})
				continue
			}
			cmd = child
			cmdName = root.Name() + " " + child.Name()
			consumed = 1
			if len(args) > 1 && !strings.HasPrefix(args[1], "-") {
				if grandchild := findSubcommand(child, args[1]); grandchild != nil {
					cmd = grandchild
					cmdName += " " + grandchild.Name()
					consumed = 2
				}
			}
		}
		flagArgsTokens := argsTokens[consumed:]

		flagArgs := shellishTokenValues(flagArgsTokens)
		for _, flagName := range longFlags(flagArgs) {
			if isSupportedFlag(cmd, flagName) {
				continue
			}
			violations = append(violations, skillContractViolation{
				path:    path,
				line:    lineNumber,
				message: fmt.Sprintf("unknown flag --%s for %s", flagName, cmdName),
			})
		}
		if cmd.Name() == "search" && !searchInvocationHasQuery(cmd, flagArgsTokens) {
			violations = append(violations, skillContractViolation{
				path:    path,
				line:    lineNumber,
				message: "search invocation lacks query text (use --text <query> or positional query)",
			})
		}
	}
	return violations
}

func searchInvocationHasQuery(cmd *cobra.Command, tokens []shellishToken) bool {
	if hasUnsupportedLineContinuation(tokens) {
		return false
	}

	for i := 0; i < len(tokens); i++ {
		token := tokens[i]
		tokenValue := token.value
		if token.isOperator() && (isShellTerminator(tokenValue) || isRedirectOperator(tokenValue)) {
			return false
		}
		if tokenValue == "--help" || tokenValue == "-h" {
			return true
		}
		if tokenValue == "--" {
			return firstQueryToken(tokens[i+1:]) != ""
		}
		if strings.HasPrefix(tokenValue, "--") {
			name, value, hasValue := splitLongFlag(tokenValue)
			if name == "text" && hasValue {
				return isValidQueryToken(shellishToken{value: value, quoted: token.quoted})
			}
			if hasValue {
				continue
			}
			if flagConsumesNext(cmd, name) {
				if i+1 >= len(tokens) {
					if name == "text" {
						return false
					}
					continue
				}
				next := tokens[i+1]
				if name == "text" {
					if strings.HasPrefix(next.value, "--") && !next.quoted {
						return false
					}
					return isValidQueryToken(next)
				}
				if next.isOperator() && (isShellTerminator(next.value) || isRedirectOperator(next.value)) {
					return false
				}
				i++
			}
			continue
		}
		if strings.HasPrefix(tokenValue, "-") {
			continue
		}
		return isValidQueryToken(token)
	}
	return false
}

func hasUnsupportedLineContinuation(tokens []shellishToken) bool {
	for _, token := range tokens {
		if token.isOperator() && token.value == `\` {
			return true
		}
	}
	return false
}

func firstQueryToken(tokens []shellishToken) string {
	for _, token := range tokens {
		if token.isOperator() && (isShellTerminator(token.value) || isRedirectOperator(token.value) || token.value == `\`) {
			return ""
		}
		if isValidQueryToken(token) {
			return token.value
		}
	}
	return ""
}

func isValidQueryToken(token shellishToken) bool {
	trimmed := strings.TrimSpace(token.value)
	if trimmed == "" {
		return false
	}
	if token.isOperator() && (isShellTerminator(trimmed) || isRedirectOperator(trimmed) || trimmed == `\`) {
		return false
	}
	return true
}

func splitLongFlag(token string) (name, value string, hasValue bool) {
	name = strings.TrimPrefix(token, "--")
	if before, after, ok := strings.Cut(name, "="); ok {
		return before, after, true
	}
	return name, "", false
}

func flagConsumesNext(cmd *cobra.Command, name string) bool {
	flag := cmd.Flags().Lookup(name)
	if flag == nil {
		flag = cmd.InheritedFlags().Lookup(name)
	}
	if flag == nil {
		flag = cmd.PersistentFlags().Lookup(name)
	}
	return flag != nil && flag.NoOptDefVal == ""
}

func validateBareSubcommand(path string, lineNumber int, text string, registeredSubcommands map[string]struct{}) []skillContractViolation {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" || strings.HasPrefix(trimmed, "backscroll ") || strings.HasPrefix(trimmed, "command -v backscroll") {
		return nil
	}
	trimmed = strings.TrimPrefix(trimmed, "$ ")
	trimmed = strings.TrimPrefix(trimmed, "> ")
	tokens := shellishFields(trimmed)
	if len(tokens) < 2 {
		return nil
	}
	command := tokens[0]
	if _, ok := registeredSubcommands[command]; !ok || !strings.HasPrefix(tokens[1], "-") {
		return nil
	}
	return []skillContractViolation{{
		path:    path,
		line:    lineNumber,
		message: fmt.Sprintf("bare backscroll subcommand %q; prefix with backscroll", command),
	}}
}

func backscrollSubcommands(root *cobra.Command) map[string]struct{} {
	commands := make(map[string]struct{})
	for _, cmd := range root.Commands() {
		commands[cmd.Name()] = struct{}{}
	}
	return commands
}

func findSubcommand(root *cobra.Command, name string) *cobra.Command {
	for _, cmd := range root.Commands() {
		if cmd.Name() == name || cmd.HasAlias(name) {
			return cmd
		}
	}
	return nil
}

type shellishTokenKind int

const (
	shellishWordToken shellishTokenKind = iota
	shellishOperatorToken
)

type shellishToken struct {
	value  string
	quoted bool
	kind   shellishTokenKind
}

func (token shellishToken) isOperator() bool {
	return token.kind == shellishOperatorToken
}

func invocationArgsTokens(tokens []shellishToken) []shellishToken {
	for i, token := range tokens {
		if token.isOperator() && isShellTerminator(token.value) {
			return tokens[:i]
		}
	}
	return tokens
}

func shellishTokenValues(tokens []shellishToken) []string {
	values := make([]string, 0, len(tokens))
	for _, token := range tokens {
		values = append(values, token.value)
	}
	return values
}

func isShellTerminator(token string) bool {
	switch token {
	case "|", "||", "&", "&&", ";", "#":
		return true
	default:
		return strings.HasPrefix(token, "#")
	}
}

func isRedirectOperator(token string) bool {
	trimmed := strings.TrimSpace(token)
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, "<") && strings.HasSuffix(trimmed, ">") && len(trimmed) > 2 {
		return false
	}

	rest := trimmed
	for len(rest) > 0 && rest[0] >= '0' && rest[0] <= '9' {
		rest = rest[1:]
	}
	if rest == "" {
		return false
	}

	if strings.HasPrefix(rest, "&>>") || strings.HasPrefix(rest, "&>") {
		return true
	}
	if strings.HasPrefix(rest, ">>") || strings.HasPrefix(rest, ">") || strings.HasPrefix(rest, "<<") || strings.HasPrefix(rest, "<<<") || strings.HasPrefix(rest, "<") || strings.HasPrefix(rest, "<>") {
		return true
	}
	if strings.HasPrefix(rest, ">&") || strings.HasPrefix(rest, "<&") {
		return true
	}
	return false
}

func isInvocationStart(tokens []string, index int) bool {
	if index == 0 {
		return true
	}
	previous := tokens[index-1]
	if previous == "$" || previous == ">" || isShellTerminator(previous) {
		return true
	}
	for _, token := range tokens[:index] {
		if !isShellAssignment(token) {
			return false
		}
	}
	return true
}

func isShellAssignment(token string) bool {
	name, _, ok := strings.Cut(token, "=")
	if !ok || name == "" || strings.HasPrefix(name, "-") {
		return false
	}
	for _, r := range name {
		if r == '_' || r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			continue
		}
		return false
	}
	return true
}

func longFlags(tokens []string) []string {
	var flags []string
	for _, token := range tokens {
		if !strings.HasPrefix(token, "--") || token == "--" {
			continue
		}
		name := strings.TrimPrefix(token, "--")
		if before, _, ok := strings.Cut(name, "="); ok {
			name = before
		}
		name = strings.TrimRight(name, ",.;:)]}")
		if name != "" {
			flags = append(flags, name)
		}
	}
	return flags
}

func isSupportedFlag(cmd *cobra.Command, name string) bool {
	if name == "help" {
		return true
	}
	if cmd.Parent() == nil && name == "version" {
		return true
	}
	return cmd.Flags().Lookup(name) != nil ||
		cmd.InheritedFlags().Lookup(name) != nil ||
		cmd.PersistentFlags().Lookup(name) != nil
}

func isCommandVBackscroll(tokens []string, index int) bool {
	return index >= 2 && tokens[index-2] == "command" && tokens[index-1] == "-v"
}

func isURLToken(token string) bool {
	return strings.Contains(token, "://")
}

func withoutInlineCodeSpans(line string) string {
	if strings.HasPrefix(strings.TrimSpace(line), "```") {
		return line
	}
	var out strings.Builder
	for {
		start := strings.Index(line, "`")
		if start == -1 {
			out.WriteString(line)
			return out.String()
		}
		out.WriteString(line[:start])
		line = line[start+1:]
		end := strings.Index(line, "`")
		if end == -1 {
			out.WriteString(line)
			return out.String()
		}
		out.WriteByte(' ')
		line = line[end+1:]
	}
}

func inlineCodeSpans(line string) []string {
	if strings.HasPrefix(strings.TrimSpace(line), "```") {
		return nil
	}
	var spans []string
	for {
		start := strings.Index(line, "`")
		if start == -1 {
			return spans
		}
		line = line[start+1:]
		end := strings.Index(line, "`")
		if end == -1 {
			return spans
		}
		spans = append(spans, line[:end])
		line = line[end+1:]
	}
}

func shellishFields(text string) []string {
	tokens := shellishTokens(text)
	fields := make([]string, 0, len(tokens))
	for _, token := range tokens {
		fields = append(fields, token.value)
	}
	return fields
}

func shellishTokens(text string) []shellishToken {
	var tokens []shellishToken
	var current strings.Builder
	var quote rune
	wordStarted := false
	tokenQuoted := false

	flushWord := func() {
		if !wordStarted {
			return
		}
		value := current.String()
		if !tokenQuoted {
			value = cleanUnquotedMarkdownToken(value)
		}
		tokens = append(tokens, shellishToken{
			value:  value,
			quoted: tokenQuoted,
			kind:   shellishWordToken,
		})
		current.Reset()
		wordStarted = false
		tokenQuoted = false
	}
	appendOperator := func(value string) {
		flushWord()
		tokens = append(tokens, shellishToken{
			value: value,
			kind:  shellishOperatorToken,
		})
	}

	runes := []rune(text)
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		switch {
		case quote != 0:
			if r == quote {
				quote = 0
				continue
			}
			wordStarted = true
			current.WriteRune(r)
		case r == '\'' || r == '"':
			quote = r
			wordStarted = true
			tokenQuoted = true
		case r == '\t' || r == ' ':
			flushWord()
		case r == '\\':
			appendOperator(`\`)
		case isDigitRune(r) && wordStarted:
			current.WriteRune(r)
		case r == ';' || r == '|' || r == '&' || r == '#' || r == '<' || r == '>' || isDigitRune(r):
			if operator, width := scanShellOperator(runes, i); width > 0 {
				appendOperator(operator)
				i += width - 1
				continue
			}
			wordStarted = true
			current.WriteRune(r)
		default:
			wordStarted = true
			current.WriteRune(r)
		}
	}
	flushWord()
	return tokens
}

func scanShellOperator(runes []rune, index int) (string, int) {
	if index >= len(runes) {
		return "", 0
	}
	if width := scanControlOperator(runes, index); width > 0 {
		return string(runes[index : index+width]), width
	}

	start := index
	for index < len(runes) && isDigitRune(runes[index]) {
		index++
	}
	redirect, width := scanRedirectOperator(runes, index)
	if width == 0 {
		return "", 0
	}
	operatorEnd := index + width
	if redirect == ">&" || redirect == "<&" {
		for operatorEnd < len(runes) && isDigitRune(runes[operatorEnd]) {
			operatorEnd++
		}
	}
	return string(runes[start:operatorEnd]), operatorEnd - start
}

func scanControlOperator(runes []rune, index int) int {
	switch runes[index] {
	case ';', '#':
		return 1
	case '|':
		if hasRunePrefix(runes, index, "||") {
			return 2
		}
		return 1
	case '&':
		if hasRunePrefix(runes, index, "&&") {
			return 2
		}
		if hasRunePrefix(runes, index, "&>") || hasRunePrefix(runes, index, "&>>") {
			return 0
		}
		return 1
	}
	return 0
}

func scanRedirectOperator(runes []rune, index int) (string, int) {
	for _, operator := range []string{"<<<", "&>>", ">>", "<<", "<>", ">&", "<&", "&>", ">", "<"} {
		if hasRunePrefix(runes, index, operator) {
			return operator, len([]rune(operator))
		}
	}
	return "", 0
}

func hasRunePrefix(runes []rune, index int, prefix string) bool {
	prefixRunes := []rune(prefix)
	if index+len(prefixRunes) > len(runes) {
		return false
	}
	for i, r := range prefixRunes {
		if runes[index+i] != r {
			return false
		}
	}
	return true
}

func isDigitRune(r rune) bool {
	return r >= '0' && r <= '9'
}

func cleanUnquotedMarkdownToken(token string) string {
	return strings.Trim(token, "`.,;:()[]{}")
}

func uniqueSkillContractViolations(violations []skillContractViolation) []skillContractViolation {
	if len(violations) < 2 {
		return violations
	}
	unique := violations[:1]
	for _, violation := range violations[1:] {
		last := unique[len(unique)-1]
		if violation == last {
			continue
		}
		unique = append(unique, violation)
	}
	return unique
}

func formatSkillContractViolations(violations []skillContractViolation) string {
	var out strings.Builder
	for _, violation := range violations {
		_, _ = fmt.Fprintf(&out, "%s:%d: %s\n", violation.path, violation.line, violation.message)
	}
	return out.String()
}
