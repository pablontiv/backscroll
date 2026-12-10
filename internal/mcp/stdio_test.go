package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

func TestStdioFrames(t *testing.T) {
	t.Parallel()
	var out bytes.Buffer
	in := strings.Join([]string{
		requestBody("server/discover", ""),
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0",`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/list"}`,
		strings.ReplaceAll(requestBody("tools/list", ""), ProtocolVersion, "2025-11-25"),
		requestBody("tools/call", `,"name":"probe"`),
	}, "\n") // The last frame can end at EOF.
	s := testServer(func(context.Context, json.RawMessage) (map[string]any, error) {
		return nil, errors.New("test tool error")
	})
	if err := s.Stdio(t.Context(), strings.NewReader(in), &out); err != nil {
		t.Fatal(err)
	}
	frames := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n")
	if len(frames) != 5 {
		t.Fatalf("frames=%v", frames)
	}
	for i, want := range []string{`"supportedVersions"`, `"code":-32700`, `"code":-32602`, `"code":-32022`, `"isError":true`} {
		if !json.Valid([]byte(frames[i])) || !strings.Contains(frames[i], want) {
			t.Errorf("frame %d = %s, want %s", i, frames[i], want)
		}
	}
	if err := s.Stdio(t.Context(), strings.NewReader(in), brokenWriter{}); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("write failure = %v", err)
	}
}

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestStdioCancellation(t *testing.T) {
	t.Parallel()
	for _, notification := range []bool{false, true} {
		t.Run(map[bool]string{false: "context", true: "notification"}[notification], func(t *testing.T) {
			ctx, stop := context.WithCancel(t.Context())
			defer stop()
			reader, writer := io.Pipe()
			defer reader.Close()
			defer writer.Close()
			entered, canceled := make(chan struct{}), make(chan struct{})
			s := testServer(func(ctx context.Context, _ json.RawMessage) (map[string]any, error) {
				close(entered)
				<-ctx.Done()
				close(canceled)
				return nil, ctx.Err()
			})
			var out bytes.Buffer
			done := make(chan error, 1)
			go func() { done <- s.Stdio(ctx, reader, &out) }()
			if _, err := io.WriteString(writer, requestBody("tools/call", `,"name":"probe"`)+"\n"); err != nil {
				t.Fatal(err)
			}
			await(t, entered)
			if notification {
				frame := `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"\u0072eq"}}`
				if _, err := io.WriteString(writer, frame+"\n"+requestBody("ping", "")+"\n"); err != nil {
					t.Fatal(err)
				}
				_ = writer.Close()
			} else {
				stop()
			}
			await(t, canceled)
			select {
			case err := <-done:
				if notification {
					if err != nil || strings.Count(out.String(), "\n") != 1 || !strings.Contains(out.String(), `"resultType":"complete"`) {
						t.Fatalf("expected only subsequent ping result: %s, %v", &out, err)
					}
				} else if !errors.Is(err, context.Canceled) || out.Len() != 0 {
					t.Fatalf("expected context cancellation: %s, %v", &out, err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("stdio did not stop")
			}
		})
	}
}
