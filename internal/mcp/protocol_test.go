package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const requestMeta = `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}`

func requestBody(method, params string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":"req","method":%q,"params":{%s%s}}`, method, requestMeta, params)
}

func post(body, method, name string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Mcp-Method", method)
	r.Header.Set("Mcp-Protocol-Version", ProtocolVersion)
	if name != "" {
		r.Header.Set("Mcp-Name", name)
	}
	return r
}

func testServer(call func(context.Context, json.RawMessage) (map[string]any, error)) *Server {
	return New("dev", []Tool{{Name: "probe", Call: call, InputSchema: map[string]any{"type": "object"}}})
}

func TestProtocolValidation(t *testing.T) {
	t.Parallel()
	s := testServer(func(context.Context, json.RawMessage) (map[string]any, error) {
		return map[string]any{"value": 42}, nil
	})
	statusBody := requestBody("tools/call", `,"name":"probe"`)
	listBody := requestBody("tools/list", "")
	for _, tc := range []struct {
		name, method, tool, body string
		mutate                   func(http.Header)
		status, code             int
		text                     string
	}{
		{"discover", "server/discover", "", requestBody("server/discover", ""), nil, 200, 0, `"supportedVersions":["2026-07-28"]`},
		{"list", "tools/list", "", listBody, nil, 200, 0, `"ttlMs":300000`},
		{"unissued cursor", "tools/list", "", requestBody("tools/list", `,"cursor":"not-issued"`), nil, 400, -32602, "cursor"},
		{"ping", "ping", "", requestBody("ping", ""), nil, 200, 0, `"resultType":"complete"`},
		{"call", "tools/call", "probe", statusBody, nil, 200, 0, `"structuredContent":{"value":42}`},
		{"base64 name", "tools/call", "=?base64?cHJvYmU=?=", statusBody, nil, 200, 0, ""},
		{"bad base64", "tools/call", "=?base64?!!!!?=", statusBody, nil, 400, -32020, ""},
		{"unknown method", "initialize", "", requestBody("initialize", ""), nil, 404, -32601, ProtocolVersion},
		{"unknown tool", "tools/call", "other", requestBody("tools/call", `,"name":"other"`), nil, 400, -32602, "Unknown"},
		{"missing method header", "tools/list", "", listBody, func(h http.Header) { h.Del("Mcp-Method") }, 400, -32020, ""},
		{"duplicate method header", "tools/list", "", listBody, func(h http.Header) { h.Add("Mcp-Method", "tools/list") }, 400, -32020, ""},
		{"method mismatch", "tools/call", "", listBody, nil, 400, -32020, ""},
		{"unexpected name", "tools/list", "probe", listBody, nil, 400, -32020, ""},
		{"wrong name", "tools/call", "other", statusBody, nil, 400, -32020, ""},
		{"missing name header", "tools/call", "", statusBody, nil, 400, -32020, ""},
		{"missing name in both", "tools/call", "", requestBody("tools/call", ""), nil, 400, -32020, ""},
		{"version mismatch", "tools/list", "", listBody, func(h http.Header) { h.Set("Mcp-Protocol-Version", "2025-11-25") }, 400, -32020, ""},
		{"missing version header", "tools/list", "", listBody, func(h http.Header) { h.Del("Mcp-Protocol-Version") }, 400, -32020, ""},
		{"missing body version", "tools/list", "", `{"jsonrpc":"2.0","id":"req","method":"tools/list"}`, nil, 400, -32020, ""},
		{"unsupported version", "tools/list", "", strings.ReplaceAll(listBody, ProtocolVersion, "2025-11-25"), func(h http.Header) { h.Set("Mcp-Protocol-Version", "2025-11-25") }, 400, -32022, `"supported":["2026-07-28"]`},
		{"missing capabilities", "tools/list", "", strings.ReplaceAll(listBody, `,"io.modelcontextprotocol/clientCapabilities":{}`, ""), nil, 400, -32602, "clientCapabilities"},
		{"null metadata", "tools/list", "", `{"jsonrpc":"2.0","id":"req","method":"tools/list","params":{"_meta":null}}`, nil, 400, -32602, "_meta"},
		{"bad params", "tools/list", "", `{"jsonrpc":"2.0","id":"req","method":"tools/list","params":[]}`, nil, 400, -32602, "Invalid params"},
		{"non-string version", "tools/list", "", strings.ReplaceAll(listBody, `"2026-07-28"`, "20260728"), nil, 400, -32602, "nonempty string"},
		{"duplicate version", "tools/list", "", strings.ReplaceAll(listBody, `"2026-07-28"`, `"2025-11-25","io.modelcontextprotocol/protocolVersio\u006e":"2026-07-28"`), nil, 400, -32602, "duplicate member"},
		{"wrong arguments shape", "tools/call", "probe", requestBody("tools/call", `,"name":"probe","arguments":[]`), nil, 400, -32602, "arguments must be an object"},
		{"notification", "notifications/initialized", "", `{"jsonrpc":"2.0","method":"notifications/initialized"}`, nil, 202, 0, ""},
		{"bad notification headers", "tools/list", "", `{"jsonrpc":"2.0","method":"notifications/initialized"}`, nil, 400, 0, ""},
		{"parse error", "tools/list", "", `{"jsonrpc":"2.0",`, nil, 400, -32700, "Parse error"},
		{"batch", "tools/list", "", "[" + listBody + "]", nil, 400, -32600, "Invalid Request"},
		{"fractional ID", "tools/list", "", strings.Replace(listBody, `"req"`, "1.5", 1), nil, 400, -32600, "Invalid Request"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := post(tc.body, tc.method, tc.tool)
			if tc.mutate != nil {
				tc.mutate(r.Header)
			}
			w := httptest.NewRecorder()
			s.HTTP("").ServeHTTP(w, r)
			if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.text) || w.Header().Get("Mcp-Session-Id") != "" {
				t.Fatalf("status=%d body=%s headers=%v", w.Code, w.Body, w.Header())
			}
			if tc.code != 0 {
				var response response
				if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil || response.Error == nil || response.Error.Code != tc.code {
					t.Fatalf("want error %d, got %s (%v)", tc.code, w.Body, err)
				}
				if tc.code != -32700 && tc.code != -32600 && string(response.ID) != `"req"` {
					t.Fatalf("error had wrong ID: %s", response.ID)
				}
			} else if tc.status != 200 && w.Body.Len() != 0 {
				t.Fatal("notification got a JSON-RPC response")
			}
		})
	}
}

func TestToolErrorCanIncludeStructuredReport(t *testing.T) {
	t.Parallel()
	s := testServer(func(context.Context, json.RawMessage) (map[string]any, error) {
		return map[string]any{"valid": false}, errors.New("integrity check failed")
	})
	w := httptest.NewRecorder()
	s.HTTP("").ServeHTTP(w, post(requestBody("tools/call", `,"name":"probe"`), "tools/call", "probe"))
	for _, want := range []string{`"isError":true`, `"structuredContent":{"valid":false}`, `"text":"integrity check failed"`} {
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), want) {
			t.Fatalf("missing %s in HTTP %d: %s", want, w.Code, w.Body.String())
		}
	}
}

func TestHTTPAccess(t *testing.T) {
	t.Parallel()
	h := New("dev", nil).HTTP("test-secret")
	for _, tc := range []struct {
		name         string
		origin, auth []string
		status       int
	}{
		{"absent origin", nil, []string{"Bearer test-secret"}, 200},
		{"IPv4", []string{"http://127.0.0.1:80"}, []string{"bearer test-secret"}, 200},
		{"IPv6", []string{"http://[::1]"}, []string{"Bearer test-secret"}, 200},
		{"localhost", []string{"http://localhost"}, []string{"Bearer test-secret"}, 200},
		{"foreign", []string{"http://remote.invalid"}, []string{"Bearer test-secret"}, 403},
		{"HTTPS", []string{"https://localhost"}, nil, 403},
		{"userinfo", []string{"http://localhost@remote.invalid"}, nil, 403},
		{"duplicate origin", []string{"http://localhost", "http://localhost"}, nil, 403},
		{"invalid port", []string{"http://localhost:99999"}, nil, 403},
		{"origin path", []string{"http://localhost/"}, nil, 403},
		{"missing token", nil, nil, 401},
		{"token prefix", nil, []string{"Bearer test-secre"}, 401},
		{"wrong scheme", nil, []string{"Basic test-secret"}, 401},
		{"duplicate token", nil, []string{"Bearer test-secret", "Bearer test-secret"}, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := post(requestBody("server/discover", ""), "server/discover", "")
			r.Header["Origin"], r.Header["Authorization"] = tc.origin, tc.auth
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.status || (w.Code == 401 && w.Header().Get("WWW-Authenticate") != "Bearer") || strings.Contains(w.Body.String(), "test-secret") {
				t.Fatalf("status=%d headers=%v body=%s", w.Code, w.Header(), w.Body)
			}
		})
	}
}

func TestHTTPMethodAndFrameLimit(t *testing.T) {
	t.Parallel()
	h := New("dev", nil).HTTP("")
	for _, tc := range []struct {
		method, path, contentType, body string
		status                          int
	}{
		{"GET", "/mcp", "", "", 405},
		{"DELETE", "/mcp", "", "", 405},
		{"POST", "/other", "", "", 404},
		{"POST", "/mcp", "text/plain", "", 415},
		{"POST", "/mcp", "application/json", strings.Repeat(" ", maxFrame+1), 413},
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", tc.contentType)
		h.ServeHTTP(w, r)
		if w.Code != tc.status || (w.Code == 405 && w.Header().Get("Allow") != "POST") {
			t.Fatalf("%s %s: got %d, want %d", tc.method, tc.path, w.Code, tc.status)
		}
	}
}

func TestHTTPConcurrentlyPropagatesDisconnect(t *testing.T) {
	t.Parallel()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skipf("loopback TCP unavailable: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	entered, canceled := make(chan struct{}), make(chan struct{})
	h := testServer(func(ctx context.Context, raw json.RawMessage) (map[string]any, error) {
		if string(raw) == `{"wait":true}` {
			close(entered)
			<-ctx.Done()
			close(canceled)
			return nil, ctx.Err()
		}
		return map[string]any{"arguments": raw}, nil
	}).HTTP("")
	s := httptest.NewUnstartedServer(h)
	_ = s.Listener.Close()
	s.Listener = l
	s.Start()
	t.Cleanup(s.Close)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	request := func(ctx context.Context, body string) (*http.Response, error) {
		r, err := http.NewRequestWithContext(ctx, "POST", s.URL+"/mcp", strings.NewReader(body))
		if err != nil {
			return nil, err
		}
		r.Header = post("", "tools/call", "probe").Header
		return s.Client().Do(r)
	}
	go func() {
		resp, err := request(ctx, requestBody("tools/call", `,"name":"probe","arguments":{"wait":true}`))
		if resp != nil {
			_ = resp.Body.Close()
		}
		done <- err
	}()
	await(t, entered)
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			body := requestBody("tools/call", fmt.Sprintf(`,"name":"probe","arguments":{"i":%d}`, i))
			callCtx, stop := context.WithTimeout(t.Context(), 5*time.Second)
			defer stop()
			resp, err := request(callCtx, body)
			if err != nil {
				t.Error(err)
				return
			}
			defer resp.Body.Close()
			encoded, err := io.ReadAll(resp.Body)
			if err != nil || resp.StatusCode != 200 || !strings.Contains(string(encoded), fmt.Sprintf(`"arguments":{"i":%d}`, i)) {
				t.Errorf("client %d: %s (HTTP %d, %v)", i, encoded, resp.StatusCode, err)
			}
		})
	}
	wg.Wait()
	cancel()
	await(t, canceled)
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel request: %v", err)
	}
}

func await(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for event")
	}
}
