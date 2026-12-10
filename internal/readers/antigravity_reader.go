package readers

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/pablontiv/backscroll/internal/directsearch"
	"github.com/pablontiv/backscroll/internal/input_config"
	"github.com/pablontiv/backscroll/internal/models"
	"github.com/pablontiv/backscroll/internal/sync"
)

// AntigravityReader reads native full transcripts, not compact logs or protobuf.
type AntigravityReader struct{}

func (*AntigravityReader) Name() string           { return "antigravity" }
func (*AntigravityReader) IngestionEpoch() uint64 { return 1 }
func (*AntigravityReader) Discover(ctx context.Context, def input_config.InputDefinition) ([]string, error) {
	return input_config.DiscoverAntigravityTranscripts(ctx, def.Discover)
}
func (*AntigravityReader) Hash(ctx context.Context, path string) (string, error) {
	return hashFile(ctx, path)
}

type antigravityStep struct {
	Type      string `json:"type"`
	Source    string `json:"source"`
	Index     *int64 `json:"step_index"`
	Timestamp string `json:"timestamp"`
	Status    string `json:"status"`
	Content   string `json:"content"`
	Thinking  string `json:"thinking"`
	ToolCalls []struct {
		Name string          `json:"name"`
		Args json.RawMessage `json:"args"`
	} `json:"tool_calls"`
}

type antigravityResult struct {
	row     int
	content string
	status  string
}

// Parse retains the first record at each step index and emits stable per-kind
// identities only when the profile summary verifies the conversation.
func (*AntigravityReader) Parse(ctx context.Context, path string, def input_config.InputDefinition) (models.ParsedFile, error) {
	hash, err := hashFile(ctx, path)
	if err != nil {
		return models.ParsedFile{}, err
	}
	meta := antigravitySummary(ctx, path, def.Discover.Roots)
	if err := ctx.Err(); err != nil {
		return models.ParsedFile{}, err
	}
	parsed := models.ParsedFile{Path: path, Hash: hash, Cwd: meta.cwd}
	if meta.nested {
		return parsed, nil
	}

	seen := make(map[int64]bool)
	var calls []int
	var results []antigravityResult
	var previous int64 = -1
	finishBatch := func() {
		if len(calls) == len(results) {
			for i, row := range calls {
				if row < 0 {
					continue
				}
				call, result := &parsed.Records[row], results[i]
				call.ExitCode, call.IsError = antigravityOutcome(call.ToolName, result)
				if result.row >= 0 {
					out := &parsed.Records[result.row]
					out.ExitCode, out.IsError, out.SearchEcho = call.ExitCode, call.IsError, call.SearchEcho
				}
			}
		}
		calls, results = nil, nil
	}

	err = sync.IterateJSONLFileContext(ctx, path, func(_ int, line []byte) error {
		var step antigravityStep
		if json.Unmarshal(line, &step) != nil || step.Index == nil || *step.Index < 0 || seen[*step.Index] {
			// An unreadable or repeated physical step cannot prove adjacency.
			calls, results = nil, nil
			return nil
		}
		index := *step.Index
		seen[index] = true
		generic := step.Type == "GENERIC" && step.Source == "MODEL"
		if step.Type == "GENERIC" {
			if !generic || index-1 != previous {
				calls, results = nil, nil
			}
		} else {
			finishBatch()
		}
		previous = index
		ts, _ := time.Parse(time.RFC3339Nano, step.Timestamp)
		emit := func(role, content, contentType, kind string) int {
			msg := models.Message{Role: role, Origin: messageOriginForRole(role), Content: content,
				ContentType: contentType, Timestamp: ts, SessionID: meta.id, Cwd: meta.cwd}
			if meta.id != "" {
				msg.UUID = fmt.Sprintf("antigravity:%s:step:%d#%s", meta.id, index, kind)
			}
			parsed.Records = append(parsed.Records, msg)
			return len(parsed.Records) - 1
		}
		prose := func(role, content string) {
			if text, kind := normalizeText(content); text != "" {
				emit(role, text, kind, "text")
			}
		}
		switch {
		case step.Type == "USER_INPUT" && step.Source == "USER_EXPLICIT":
			prose("user", unwrapAntigravityUser(step.Content))
		case step.Type == "PLANNER_RESPONSE" && step.Source == "MODEL":
			prose("assistant", step.Content)
			if def.Decode.IndexReasoning {
				if text := sync.NormalizeWhitespace(step.Thinking); text != "" {
					emit("reasoning", text, "reasoning", "reasoning")
				}
			}
			for i, tool := range step.ToolCalls {
				if err := ctx.Err(); err != nil {
					return err
				}
				var args map[string]json.RawMessage
				if strings.TrimSpace(tool.Name) == "" || json.Unmarshal(tool.Args, &args) != nil || args == nil {
					calls = append(calls, -1) // preserve the physical batch position
					continue
				}
				row := emit("assistant", SerializeToolInput(tool.Name, tool.Args), "tool", "call:"+strconv.Itoa(i))
				call := &parsed.Records[row]
				call.ToolName = tool.Name
				if tool.Name == "run_command" {
					var command string
					if json.Unmarshal(args["CommandLine"], &command) == nil {
						call.CommandHead = commandHeadFromText(command)
						call.SearchEcho = directsearch.IsDirectSearchCommand(command)
					}
				}
				calls = append(calls, row)
			}
		case generic:
			result := antigravityResult{row: -1, content: step.Content, status: step.Status}
			if text := strings.TrimSpace(step.Content); text != "" {
				result.row = emit("tool", truncateRunes(text, MaxToolTextLen), "tool", "result")
			}
			if len(calls) != 0 {
				if len(results) < len(calls) {
					results = append(results, result)
				} else {
					// Extra results invalidate the entire run, not just the excess.
					calls, results = nil, nil
				}
			}
		}
		return nil
	})
	if err != nil {
		return models.ParsedFile{}, err
	}
	finishBatch()
	return parsed, ctx.Err()
}

var antigravityWrappers = []*regexp.Regexp{
	regexp.MustCompile(`(?s)<t3_code_instructions>.*?</t3_code_instructions>`),
	regexp.MustCompile(`(?s)<runtime_info>.*?</runtime_info>`),
	regexp.MustCompile(`(?s)<workspace_folders>.*?</workspace_folders>`),
	regexp.MustCompile(`(?s)<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>`),
	regexp.MustCompile(`(?s)<USER_SETTINGS_CHANGE>.*?</USER_SETTINGS_CHANGE>`),
}

func unwrapAntigravityUser(text string) string {
	for _, wrapper := range antigravityWrappers {
		text = wrapper.ReplaceAllString(text, " ")
	}
	text = strings.TrimSpace(text)
	for _, tag := range []string{"USER_REQUEST", "user_request"} {
		inner, ok := strings.CutPrefix(text, "<"+tag+">")
		if ok {
			closeTag := "</" + tag + ">"
			if inner, ok := strings.CutSuffix(inner, closeTag); ok && !strings.Contains(inner, closeTag) {
				return inner
			}
		}
	}
	return text
}

func antigravityOutcome(tool string, result antigravityResult) (*int, *bool) {
	if result.status == "RUNNING" || result.status == "CANCELED" {
		return nil, nil
	}
	var exit *int
	if tool == "run_command" {
		exit = antigravityExitCode(result.content)
	}
	switch {
	case result.status == "ERROR" || result.status == "INVALID" || exit != nil && *exit != 0:
		failed := true
		return exit, &failed
	case result.status == "DONE" && exit != nil && *exit == 0:
		failed := false
		return exit, &failed
	default:
		return exit, nil
	}
}

func antigravityExitCode(content string) *int {
	content = strings.TrimSpace(content)
	var exit *int
	for line := range strings.SplitSeq(content, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "Command output:") {
			return exit
		}
		code, ok := strings.CutPrefix(line, "Command exited with code ")
		if !ok {
			continue
		}
		code, ok = strings.CutSuffix(code, ".")
		if n, err := strconv.Atoi(code); ok && err == nil {
			if exit != nil {
				return nil // ambiguous headers
			}
			exit = &n
		}
	}
	// An empty-output result may consist solely of the exit header. In any
	// other text without a header boundary, a matching line is not proof.
	if strings.Contains(content, "\n") {
		return nil
	}
	return exit
}
