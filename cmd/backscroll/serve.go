package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pablontiv/backscroll/internal/mcp"
	"github.com/spf13/cobra"
)

const defaultMCPTokenEnv = "BACKSCROLL_MCP_TOKEN"

func newServeCmd(stdout, stderr io.Writer, policy startupPolicyFunc, coordinator *startupCoordinator) *cobra.Command {
	var stdio, allowNonLoopback bool
	var taskTTL time.Duration
	var listen, tokenEnv, token, network string
	cmd := &cobra.Command{
		Use:          "serve",
		Short:        "Serve Backscroll queries and index maintenance over stateless MCP",
		SilenceUsage: true,
		Args: func(cmd *cobra.Command, args []string) error {
			if err := cobra.NoArgs(cmd, args); err != nil {
				return err
			}
			if taskTTL < time.Millisecond {
				return fmt.Errorf("--task-ttl must be at least 1ms")
			}
			if stdio {
				for _, flag := range []string{"listen", "allow-non-loopback", "token-env"} {
					if cmd.Flags().Changed(flag) {
						return fmt.Errorf("--%s is HTTP-only and cannot be used with --stdio", flag)
					}
				}
				return nil
			}
			var err error
			network, token, err = validateMCPListen(listen, tokenEnv, allowNonLoopback, cmd.Flags().Changed("token-env"))
			return err
		},
		RunE: func(cmd *cobra.Command, _ []string) error {
			progress := &mcpProgressWriter{out: stderr}
			tasks := newMCPTaskService(cmd.Context(), coordinator, progress, taskTTL)
			defer tasks.close()
			server := mcp.NewWithTasks(version, mcpCatalog(policy, progress, coordinator.syncService), tasks, tasks.rebuildTool())
			if stdio {
				err := server.Stdio(cmd.Context(), cmd.InOrStdin(), stdout)
				if errors.Is(err, context.Canceled) && cmd.Context().Err() == context.Canceled {
					return nil
				}
				return err
			}
			return listenMCP(cmd.Context(), stderr, network, listen, server.HTTP(token))
		},
	}
	cmd.Flags().DurationVar(&taskTTL, "task-ttl", defaultTaskTTL, "Lifetime of MCP task handles (at least 1ms)")
	cmd.Flags().BoolVar(&stdio, "stdio", false, "Exchange newline-delimited MCP frames on stdin and stdout")
	cmd.Flags().StringVar(&listen, "listen", "127.0.0.1:0", "HTTP listening IP:port (0 selects a free port)")
	cmd.Flags().BoolVar(&allowNonLoopback, "allow-non-loopback", false, "Permit non-loopback HTTP binding (requires a bearer token)")
	cmd.Flags().StringVar(&tokenEnv, "token-env", defaultMCPTokenEnv, "Environment variable containing the HTTP bearer token")
	return cmd
}

func validateMCPListen(listen, tokenEnv string, allowNonLoopback, explicitTokenEnv bool) (network, token string, err error) {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return "", "", fmt.Errorf("invalid --listen: expected a literal IP and port: %w", err)
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || ip.Zone() != "" {
		return "", "", fmt.Errorf("invalid --listen: host must be a literal IP address without a zone")
	}
	if _, err := strconv.ParseUint(port, 10, 16); err != nil || strings.HasPrefix(port, "+") {
		return "", "", fmt.Errorf("invalid --listen port: expected 0 through 65535")
	}
	if !ip.IsLoopback() && !allowNonLoopback {
		return "", "", fmt.Errorf("non-loopback --listen requires --allow-non-loopback and a bearer token")
	}
	if tokenEnv == "" || strings.ContainsAny(tokenEnv, "=\x00") {
		return "", "", fmt.Errorf("--token-env must name an environment variable")
	}
	token = os.Getenv(tokenEnv)
	if token == "" && (allowNonLoopback || explicitTokenEnv) {
		return "", "", fmt.Errorf("a bearer token is required in the --token-env variable")
	}
	if strings.ContainsFunc(token, func(r rune) bool { return r <= ' ' || r >= 127 }) {
		return "", "", fmt.Errorf("bearer token must consist of visible ASCII characters")
	}
	network = "tcp6"
	if ip.Is4() {
		network = "tcp4"
	}
	return network, token, nil
}

type mcpProgressWriter struct {
	mu  sync.Mutex
	out io.Writer
}

func (w *mcpProgressWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.out.Write(p)
}

func listenMCP(ctx context.Context, stderr io.Writer, network, address string, handler http.Handler) error {
	listener, err := (&net.ListenConfig{}).Listen(ctx, network, address)
	if err != nil {
		return fmt.Errorf("MCP HTTP listener: %w (check local TCP permissions or use backscroll serve --stdio)", err)
	}
	defer listener.Close()
	if _, err := fmt.Fprintf(stderr, "http://%s/mcp\n", listener.Addr()); err != nil {
		return err
	}
	return serveMCPHTTP(ctx, listener, handler)
}

func serveMCPHTTP(ctx context.Context, listener net.Listener, handler http.Handler) error {
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		// BaseContext cancels all in-flight queries and startup owners first.
		// Bound the wait for network clients that have not read their response.
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		shutdownErr := server.Shutdown(shutdown)
		if shutdownErr != nil {
			_ = server.Close()
		}
		if err := <-done; !errors.Is(err, http.ErrServerClosed) {
			return errors.Join(err, shutdownErr)
		}
		return shutdownErr
	}
}
