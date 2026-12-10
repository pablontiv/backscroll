package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/pablontiv/backscroll/internal/compat"
	"github.com/pablontiv/backscroll/internal/config"
	"github.com/pablontiv/backscroll/internal/mcp"
	"github.com/pablontiv/backscroll/internal/startuplock"
	"github.com/pablontiv/backscroll/internal/storage"
)

func mcpFrame(method, name, args string) string {
	params := `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}`
	if name != "" {
		params += fmt.Sprintf(`,"name":%q,"arguments":%s`, name, args)
	}
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":42,"method":%q,"params":{%s}}`, method, params)
}

func mcpHTTPRequest(t *testing.T, ctx context.Context, endpoint, method, name, args string) *http.Request {
	t.Helper()
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(mcpFrame(method, name, args)))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/json, text/event-stream")
	r.Header.Set("Mcp-Method", method)
	r.Header.Set("Mcp-Protocol-Version", mcp.ProtocolVersion)
	if name != "" {
		r.Header.Set("Mcp-Name", name)
	}
	return r
}

func decodeMap(t *testing.T, body string) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal([]byte(body), &payload); err != nil {
		t.Fatalf("decode %q: %v", body, err)
	}
	return payload
}

func mcpResult(t *testing.T, body string) (map[string]any, bool, string) {
	t.Helper()
	response := decodeMap(t, body)
	result, ok := response["result"].(map[string]any)
	if !ok || response["id"] != float64(42) {
		t.Fatalf("invalid MCP response: %s", body)
	}
	structured, _ := result["structuredContent"].(map[string]any)
	return structured, result["isError"] == true, result["content"].([]any)[0].(map[string]any)["text"].(string)
}

func TestServeValidationAndDiscoveryWithoutIndex(t *testing.T) {
	home := t.TempDir()
	dbPath := filepath.Join(home, "db")
	t.Setenv("HOME", home)
	t.Setenv("BACKSCROLL_CONFIG_DIR", home)
	t.Setenv("BACKSCROLL_DATABASE_PATH", dbPath)
	t.Setenv(defaultMCPTokenEnv, "")
	t.Setenv("MCP_TEST_TOKEN", "example-token")
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"extra"}, "unknown command"},
		{[]string{"--stdio", "--listen=127.0.0.1:0"}, "HTTP-only"},
		{[]string{"--stdio", "--token-env=MCP_TEST_TOKEN"}, "HTTP-only"},
		{[]string{"--stdio", "--allow-non-loopback"}, "HTTP-only"},
		{[]string{"--stdio", "--task-ttl=0s"}, "at least 1ms"},
		{[]string{"--stdio", "--task-ttl=500us"}, "at least 1ms"},
		{[]string{"--stdio", "--task-ttl=soon"}, "invalid argument"},
		{[]string{"--listen=0.0.0.0:0"}, "non-loopback"},
		{[]string{"--listen=0.0.0.0:0", "--allow-non-loopback"}, "bearer token"},
		{[]string{"--allow-non-loopback"}, "bearer token"},
		{[]string{"--listen=127.0.0.1:99999"}, "port"},
		{[]string{"--listen=127.0.0.1"}, "IP and port"},
		{[]string{"--listen=example.invalid:0"}, "literal IP"},
		{[]string{"--token-env="}, "environment variable"},
	} {
		if _, _, err := runCmd(append([]string{"serve"}, tc.args...)...); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("serve %v = %v, want %q", tc.args, err, tc.want)
		}
	}
	if net, token, err := validateMCPListen("0.0.0.0:0", "MCP_TEST_TOKEN", true, true); net != "tcp4" || token != "example-token" || err != nil {
		t.Fatalf("explicit authenticated non-loopback bind: %s, %v", net, err)
	}
	if net, _, err := validateMCPListen("[::1]:0", defaultMCPTokenEnv, false, false); net != "tcp6" || err != nil {
		t.Fatalf("IPv6 loopback bind: %s, %v", net, err)
	}
	t.Setenv("MCP_TEST_TOKEN", "invalid token")
	if _, _, err := validateMCPListen("127.0.0.1:0", "MCP_TEST_TOKEN", false, true); err == nil {
		t.Fatal("accepted malformed bearer token")
	}

	var in, out bytes.Buffer
	root := buildRootCmd(&out, io.Discard)
	root.SetIn(&in)
	fmt.Fprintln(&in, mcpFrame("server/discover", "", ""))
	fmt.Fprintln(&in, mcpFrame("tools/list", "", ""))
	invalid := []struct{ tool, args, want string }{
		{"search", `{"query":"marker"}`, "exactly one project scope"},
		{"search", `{"query":"marker","all_projects":true,"project":"p"}`, "exactly one project scope"},
		{"search", `{"query":"marker","all_projects":true,"after":"yesterday"}`, "after"},
		{"search", `{"query":"marker","all_projects":true,"max_tokens":-1}`, "max_tokens"},
		{"search", `{"query":"marker","all_projects":true,"fields":"brief"}`, "fields"},
		{"search", `{"query":"marker","all_projects":true,"limit":10,"limit":20}`, `duplicate member "limit"`},
		{"search", `{"query":"marker","all_projects":true,"limit":null}`, "omit optional arguments"},
		{"list", `{"all_projects":true,"limit":"10"}`, "invalid tool arguments"},
		{"list", `{"all_projects":true,"order":"invalid"}`, "order"},
		{"list", `{"all_projects":true,"recent":1,"limit":1}`, "recent"},
		{"list", `{"all_projects":true,"offset":-1}`, "offset"},
		{"context", `{"uuid":"x","ordinal":0}`, "one anchor selector"},
		{"patterns", `{"all_projects":true,"kind":"vectors"}`, "kind"},
		{"patterns", `{"all_projects":true,"kind":"commands","origin":"human"}`, "origin"},
		{"patterns", `{"all_projects":true,"kind":"commands","min_support":-1}`, "support"},
		{"patterns", `{"all_projects":true,"kind":"commands","after":"yesterday"}`, "after"},
		{"patterns", `{"all_projects":true,"kind":"corrections","pending":"true"}`, "invalid tool arguments"},
		{"patterns", `{"all_projects":true,"kind":"corrections","batch":1.5}`, "invalid tool arguments"},
		{"patterns", `{"all_projects":true,"kind":"corrections","batch":-1}`, "batch"},
		{"patterns", `{"all_projects":true,"kind":"sequences","trend":true}`, "trend"},
		{"patterns", `{"all_projects":true,"kind":"sequences","min_length":7,"max_length":0}`, "min-length"},
		{"patterns", `{"all_projects":true,"kind":"commands","max_length":-1}`, "max-length"},
		{"patterns", `{"all_projects":true,"kind":"templates","max_length":1,"min_length":0}`, "min-length"},
		{"status", `{"root":"/etc"}`, "invalid tool arguments"},
		{"config", `{"project":"x"}`, "invalid tool arguments"},
		{"validate", `{"repair":true}`, "invalid tool arguments"},
		{"annotate", `{"kind":"correction","label":"valid"}`, "must provide either"},
		{"annotate", `{"uuid":"id","kind":"correction","label":"valid","ordinal":-1}`, "non-negative"},
		{"annotate", `{"uuid":"id","label":"valid"}`, "required"},
		{"recover", `{"dry_run":true}`, "nonempty"},
		{"recover", `{"from":"db","dry_run":"true"}`, "invalid tool arguments"},
		{"recover", `{"from":"db","dry_run":null}`, "omit optional arguments"},
		{"recover", `{"from":"db\u0000trailing"}`, "NUL"},
	}
	for _, tc := range invalid {
		fmt.Fprintln(&in, mcpFrame("tools/call", "backscroll_"+tc.tool, tc.args))
	}
	fmt.Fprintln(&in, mcpFrame("tools/call", "backscroll_sync", `{"async_only":true}`))
	fmt.Fprintln(&in, `{"jsonrpc":"2.0","id":43,"method":"tasks/get","params":{"taskId":"missing","_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{"extensions":{"io.modelcontextprotocol/tasks":{}}}}}}`)
	if err := executeRoot(t.Context(), root, []string{"serve", "--stdio"}); err != nil {
		t.Fatal(err)
	}
	frames := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(frames) != 4+len(invalid) || !strings.Contains(frames[0], `"supportedVersions":["2026-07-28"]`) {
		t.Fatalf("wrong discovery output: %s", &out)
	}
	tools := decodeMap(t, frames[1])["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 11 || !strings.Contains(frames[0], `"io.modelcontextprotocol/tasks":{}`) {
		t.Fatalf("catalog count=%d", len(tools))
	}
	schemas := map[string]map[string]any{}
	for _, tool := range tools {
		definition := tool.(map[string]any)
		name := definition["name"].(string)
		schemas[name] = definition["inputSchema"].(map[string]any)
		a := definition["annotations"].(map[string]any)
		readOnly := name != "backscroll_sync" && name != "backscroll_rebuild" && name != "backscroll_annotate" && name != "backscroll_recover"
		if a["readOnlyHint"] != readOnly || a["idempotentHint"] != readOnly || a["openWorldHint"] != (name == "backscroll_recover") {
			t.Fatalf("annotations: %v", a)
		}
	}
	for _, name := range []string{"backscroll_config", "backscroll_validate"} {
		if want := decodeMap(t, `{"type":"object","properties":{},"additionalProperties":false}`); !reflect.DeepEqual(schemas[name], want) {
			t.Errorf("%s schema = %v, want %v", name, schemas[name], want)
		}
	}
	fields := schemas["backscroll_search"]["properties"].(map[string]any)["fields"]
	if want := decodeMap(t, `{"type":"string","enum":["minimal","full"],"default":"minimal"}`); !reflect.DeepEqual(fields, want) {
		t.Errorf("search fields schema = %v, want %v", fields, want)
	}
	properties := schemas["backscroll_patterns"]["properties"].(map[string]any)
	for _, tc := range []struct {
		name, kind string
		defaultVal any
	}{
		{"pending", "boolean", false}, {"trend", "boolean", false},
		{"batch", "integer", float64(0)}, {"min_length", "integer", float64(2)}, {"max_length", "integer", float64(6)},
	} {
		p, ok := properties[tc.name].(map[string]any)
		if !ok || p["type"] != tc.kind || p["default"] != tc.defaultVal || (tc.kind == "integer" && p["minimum"] != float64(0)) {
			t.Errorf("patterns %s schema = %v", tc.name, p)
		}
	}
	for i, tc := range invalid {
		payload, isErr, text := mcpResult(t, frames[2+i])
		if !isErr || payload != nil || !strings.Contains(text, tc.want) {
			t.Errorf("%s %s: %s, want %q", tc.tool, tc.args, frames[2+i], tc.want)
		}
	}
	if !strings.Contains(frames[len(frames)-2], `"code":"unsupported_capability"`) ||
		!strings.Contains(frames[len(frames)-1], `"code":"task_not_found_or_expired"`) {
		t.Fatalf("unexpected task errors: %s", frames[len(frames)-2:])
	}
	for _, path := range []string{dbPath, dbPath + ".startup-sync.lock"} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("discovery or invalid request touched %s: %v", path, err)
		}
	}
}

// Exercise the actual serve command and its request-driven startup wiring.
func TestServeConcurrentClientsSnapshotAndRestart(t *testing.T) {
	dbPath, cleanup := testEnv(t)
	defer cleanup()
	root := t.TempDir()
	writeInputManifest(t, "", "claude", root, []string{"**/*.jsonl"}, nil)
	session := filepath.Join(root, "project-one", "one.jsonl")
	writeFile(t, session, `{"uuid":"one-u","timestamp":"2026-01-12T12:00:00Z","sessionId":"one","cwd":"/work/alpha","type":"user","message":{"role":"user","content":"notes with zephyrquartz marker"}}`+"\n")
	seedDatedPatterns(t, dbPath)
	t.Setenv(defaultMCPTokenEnv, "test-token")
	t.Setenv("BACKSCROLL_STARTUP_DIAGNOSTICS", "1")
	endpoint, shutdown := startServeForTest(t, "127.0.0.1:0")
	client := &http.Client{Timeout: 10 * time.Second}
	defer client.CloseIdleConnections()
	call := func(t *testing.T, endpoint, name, args string) map[string]any {
		t.Helper()
		r := mcpHTTPRequest(t, t.Context(), endpoint, "tools/call", "backscroll_"+name, args)
		r.Header.Set("Authorization", "Bearer test-token")
		resp, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != 200 || resp.Header.Get("Mcp-Session-Id") != "" {
			t.Fatalf("tools/call %s: HTTP %d %s: %v", name, resp.StatusCode, body, err)
		}
		payload, isErr, text := mcpResult(t, string(body))
		if isErr {
			t.Fatalf("tools/call %s: %s", name, text)
		}
		return payload
	}
	assertCLI := func(t *testing.T, got any, field string, args ...string) {
		t.Helper()
		out, stderr, err := runCmd(append(args, "--json")...)
		if err != nil {
			t.Fatalf("CLI %v: %v; %s", args, err, stderr)
		}
		var want any
		if err := json.Unmarshal([]byte(out), &want); err != nil {
			t.Fatal(err)
		}
		if field != "" {
			want = want.(map[string]any)[field]
		}
		if !reflect.DeepEqual(want, got) {
			t.Fatalf("CLI %v: got %#v; want %#v", args, got, want)
		}
	}
	searchArgs := `{"query":"zephyrquartz","project":"alpha"}`
	search := call(t, endpoint, "search", searchArgs)
	assertCLI(t, search["results"], "", "search", "--text", "zephyrquartz", "--project", "alpha")
	if search["count"] != float64(1) || search["sync_status"] != "completed" || search["snapshot_read"] != false {
		t.Fatalf("owner result: %v", search)
	}
	budget := call(t, endpoint, "search", `{"query":"zephyrquartz","project":"alpha","max_tokens":1,"relax":true}`)
	if budget["count"] != float64(0) || budget["omitted"] != float64(1) || budget["relaxation_stages"] == nil {
		t.Fatalf("search budget/provenance: %v", budget)
	}
	full := call(t, endpoint, "search", `{"query":"zephyrquartz","project":"alpha","fields":"full"}`)
	assertCLI(t, full["results"], "", "search", "--text", "zephyrquartz", "--project", "alpha", "--fields", "full")
	for _, name := range []string{"config", "validate"} {
		payload := call(t, endpoint, name, `{}`)
		if payload["snapshot_read"] != false || payload["sync_status"] != "completed" {
			t.Fatalf("%s owner result: %v", name, payload)
		}
		assertCLI(t, stripMCPFreshness(payload), "", name)
	}
	contextArgs := fmt.Sprintf(`{"source_path":%q,"ordinal":0}`, session)
	neighborhood := call(t, endpoint, "context", contextArgs)
	delete(neighborhood, "snapshot_read")
	delete(neighborhood, "sync_status")
	assertCLI(t, neighborhood, "", "context", "--uuid", "one-u")
	assertCLI(t, call(t, endpoint, "list", `{"all_projects":true,"recent":1}`)["sessions"], "sessions", "list", "--all-projects", "--recent", "1")
	status := call(t, endpoint, "status", `{}`)
	assertCLI(t, status["index"], "index", "status")
	if status["database"].(map[string]any)["path"] != dbPath {
		t.Fatalf("wrong status database: %v", status)
	}
	for _, kind := range []string{"commands", "failures", "templates", "corrections", "sequences"} {
		args := fmt.Sprintf(`{"kind":%q,"all_projects":true,"after":"2026-01-12","before":"2026-01-19","min_support":1}`, kind)
		payload := call(t, endpoint, "patterns", args)
		assertCLI(t, payload["patterns"], "patterns", "patterns", "--kind", kind, "--all-projects", "--after", "2026-01-12", "--before", "2026-01-19", "--min-support", "1")
		if kind == "commands" || kind == "failures" {
			encoded, _ := json.Marshal(payload)
			assertPatternDateEvents(t, kind, string(encoded), 2)
		}
	}

	lease, acquired, err := startuplock.TryAcquire(dbPath)
	if !acquired || err != nil {
		t.Fatalf("acquire canonical startup lock: %v, acquired=%v", err, acquired)
	}
	defer lease.Release()
	db, err := storage.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.DB().Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`UPDATE search_items SET text='uncommitted' WHERE uuid='one-u'`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(`INSERT INTO messages_fts(rowid,text) VALUES(999999,'uncommitted orphan')`); err != nil {
		t.Fatal(err)
	}
	if got := call(t, endpoint, "validate", `{}`); got["snapshot_read"] != true || got["sync_status"] != "sync_in_progress" || got["valid"] != true {
		t.Fatalf("validate did not see the committed snapshot: %v", got)
	}
	if got := call(t, endpoint, "config", `{}`); got["snapshot_read"] != false || got["sync_status"] != "sync_in_progress" {
		t.Fatalf("config follower result: %v", got)
	}
	// A request under the writer's lease sees the old committed row and never syncs.
	var calls sync.WaitGroup
	for range 8 {
		calls.Go(func() {
			r := mcpHTTPRequest(t, t.Context(), endpoint, "tools/call", "backscroll_search", searchArgs)
			r.Header.Set("Authorization", "Bearer test-token")
			resp, err := client.Do(r)
			if err != nil {
				t.Error(err)
				return
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			var envelope struct {
				Result struct {
					Structured map[string]any `json:"structuredContent"`
				}
			}
			if err != nil || resp.StatusCode != 200 || json.Unmarshal(body, &envelope) != nil {
				t.Errorf("concurrent response: HTTP %d, %s, %v", resp.StatusCode, body, err)
				return
			}
			got := envelope.Result.Structured
			if got["snapshot_read"] != true || got["sync_status"] != "sync_in_progress" || !reflect.DeepEqual(got["results"], search["results"]) {
				t.Errorf("snapshot response: %s", body)
			}
		})
	}
	calls.Wait()
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err := lease.Release(); err != nil {
		t.Fatal(err)
	}
	// The restarted listener reuses the URL, not the old server's connections.
	client.CloseIdleConnections()
	shutdown()
	if err := os.Remove(session); err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	restarted, _ := startServeForTest(t, u.Host)
	if restarted != endpoint {
		t.Fatalf("restart listened on %s, not %s", restarted, endpoint)
	}
	if got := call(t, restarted, "search", searchArgs); !reflect.DeepEqual(got, search) {
		t.Fatalf("post-restart results changed: %v, baseline: %v", got, search)
	}
}

type readyStderr chan string

func (w readyStderr) Write(p []byte) (int, error) {
	if strings.HasPrefix(string(p), "http://") {
		w <- strings.TrimSpace(string(p))
	}
	return len(p), nil
}

func startServeForTest(t *testing.T, address string) (string, func()) {
	t.Helper()
	ready := make(readyStderr, 1)
	done := make(chan error, 1)
	ctx, cancel := context.WithCancel(t.Context())
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			select {
			case err := <-done:
				if err != nil {
					t.Errorf("serve shutdown: %v", err)
				}
			case <-time.After(10 * time.Second):
				t.Error("serve did not shut down")
			}
		})
	}
	t.Cleanup(stop)
	go func() {
		done <- runContext(ctx, io.Discard, ready, []string{"serve", "--listen", address})
	}()
	select {
	case endpoint := <-ready:
		return endpoint, stop
	case err := <-done:
		once.Do(cancel)
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			t.Skipf("loopback TCP unavailable: %v", err)
		}
		t.Fatalf("serve startup: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("server did not announce the listen address")
	}
	return "", stop
}

func TestServeRequestCancellationReleasesStartupLease(t *testing.T) {
	dbPath, cleanup := testEnv(t)
	defer cleanup()
	coordinator := newStartupCoordinator()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	entered := make(chan struct{})
	coordinator.prepareIndex = func(ctx context.Context, _ *config.Config, class indexCommandClass) (*storage.Database, *compat.Diagnostic, error) {
		if class != indexMutation {
			t.Error("request did not become startup owner")
		}
		close(entered)
		<-ctx.Done()
		return nil, nil, ctx.Err()
	}
	server := mcp.New("dev", mcpCatalog(coordinator.defaultStartupPolicy, io.Discard, coordinator.syncService)).HTTP("")
	r := mcpHTTPRequest(t, ctx, "/mcp", "tools/call", "backscroll_status", `{}`)
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		server.ServeHTTP(httptest.NewRecorder(), r)
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("prepare did not begin")
	}
	if lease, acquired, err := startuplock.TryAcquire(dbPath); acquired || err != nil {
		if acquired {
			_ = lease.Release()
		}
		t.Fatalf("startup owner did not hold lease: acquired=%v, err=%v", acquired, err)
	}
	cancel()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("request did not stop")
	}
	lease, acquired, err := startuplock.TryAcquire(dbPath)
	if !acquired || err != nil {
		t.Fatalf("canceled request leaked lease: acquired=%v, err=%v", acquired, err)
	}
	if err := lease.Release(); err != nil {
		t.Fatal(err)
	}
}
