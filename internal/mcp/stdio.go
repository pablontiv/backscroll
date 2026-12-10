package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
)

const stdioQueueLimit = 32

// Stdio serves newline-delimited requests in order until EOF or cancellation.
// The caller owns in; close it on shutdown if a read may still be blocked.
func (s *Server) Stdio(ctx context.Context, in io.Reader, out io.Writer) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	frames, end := scanFrames(ctx, in)
	encoder := json.NewEncoder(out)
	var queue [][]byte
	var active stdioRequest
	for frames != nil || len(queue) > 0 || active.done != nil {
		if active.done == nil && len(queue) > 0 && ctx.Err() == nil {
			active = s.startStdioRequest(ctx, queue[0])
			queue[0] = nil
			queue = queue[1:]
		}
		input := frames
		if len(queue) == stdioQueueLimit {
			input = nil // backpressure rather than buffering unbounded input
		}
		select {
		case <-ctx.Done():
			if active.done != nil {
				active.cancel()
				<-active.done // join the tool so its startup lease and DB close before return
			}
			return ctx.Err()
		case frame, ok := <-input:
			if !ok {
				frames = nil
				continue
			}
			_, cancelID := frameIDs(frame)
			if cancelID != "" {
				if active.done != nil && active.id == cancelID {
					active.canceled = true
					active.cancel()
				}
				continue
			}
			queue = append(queue, frame)
		case r := <-active.done:
			active.cancel()
			active.done = nil
			if r != nil && !r.notification && !active.canceled && ctx.Err() == nil {
				if err := encoder.Encode(r); err != nil {
					return err
				}
			}
		}
	}
	select {
	case err := <-end:
		return err
	default:
		return ctx.Err()
	}
}

type stdioRequest struct {
	id       string
	done     chan *response
	cancel   context.CancelFunc
	canceled bool
}

func (s *Server) startStdioRequest(parent context.Context, frame []byte) stdioRequest {
	ctx, cancel := context.WithCancel(parent)
	id, _ := frameIDs(frame)
	done := make(chan *response, 1)
	go func() { done <- s.dispatch(ctx, frame, nil) }()
	return stdioRequest{id: id, done: done, cancel: cancel}
}

func scanFrames(ctx context.Context, in io.Reader) (<-chan []byte, <-chan error) {
	frames := make(chan []byte)
	end := make(chan error, 1)
	go func() {
		defer close(frames)
		scanner := bufio.NewScanner(in)
		scanner.Buffer(make([]byte, 4096), maxFrame+1)
		for scanner.Scan() {
			select {
			case frames <- bytes.Clone(scanner.Bytes()):
			case <-ctx.Done():
				return
			}
		}
		end <- scanner.Err()
	}()
	return frames, end
}

func frameIDs(frame []byte) (id, cancelID string) {
	body, err := Object(frame)
	if err != nil || string(body["jsonrpc"]) != `"2.0"` {
		return "", ""
	}
	if body["id"] != nil {
		return requestIDKey(body["id"]), ""
	}
	if method, _ := readString(body["method"]); method == "notifications/cancelled" {
		if params, err := Object(body["params"]); err == nil {
			return "", requestIDKey(params["requestId"])
		}
	}
	return "", ""
}

func requestIDKey(id json.RawMessage) string {
	if len(id) == 0 || !validID(id) {
		return ""
	}
	if value, ok := readString(id); ok {
		return "s" + value
	}
	if string(id) == "-0" {
		return "0"
	}
	return string(id)
}
