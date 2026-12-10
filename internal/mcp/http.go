package mcp

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

var localOrigin = regexp.MustCompile(`^http://(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?$`)

func allowedOrigin(values []string) bool {
	if len(values) == 0 {
		return true
	}
	if len(values) != 1 {
		return false
	}
	match := localOrigin.FindStringSubmatch(values[0])
	if match == nil {
		return false
	}
	if match[1] == "" {
		return true
	}
	_, err := strconv.ParseUint(match[1], 10, 16)
	return err == nil
}

func authenticated(values []string, expected [sha256.Size]byte) bool {
	if len(values) != 1 {
		return false
	}
	scheme, token, ok := strings.Cut(values[0], " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return false
	}
	actual := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(actual[:], expected[:]) == 1
}

func matchesHeader(values []string, expected string, decodeName bool) bool {
	if expected == "" {
		return len(values) == 0
	}
	if len(values) != 1 {
		return false
	}
	value := values[0]
	if decodeName && strings.HasPrefix(value, "=?base64?") && strings.HasSuffix(value, "?=") {
		decoded, err := base64.StdEncoding.Strict().DecodeString(value[len("=?base64?") : len(value)-2])
		if err != nil || !utf8.Valid(decoded) {
			return false
		}
		value = string(decoded)
	}
	return value == expected
}

func matchingHeaders(h http.Header, method, version, name string) bool {
	if !matchesHeader(h.Values("Mcp-Method"), method, false) ||
		version == "" || !matchesHeader(h.Values("Mcp-Protocol-Version"), version, false) {
		return false
	}
	switch method {
	case "tools/call", "resources/read", "prompts/get":
		return name != "" && matchesHeader(h.Values("Mcp-Name"), name, true)
	default:
		return len(h.Values("Mcp-Name")) == 0
	}
}

// HTTP returns the stateless Streamable HTTP handler. An empty token permits
// unauthenticated clients; callers are responsible for the bind policy.
func (s *Server) HTTP(token string) http.Handler {
	expected := sha256.Sum256([]byte(token))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store") // the tool catalog is stable; queries can contain private data
		if r.URL.Path != "/mcp" {
			http.NotFound(w, r)
			return
		}
		if !allowedOrigin(r.Header.Values("Origin")) {
			http.Error(w, "Forbidden Origin", http.StatusForbidden)
			return
		}
		if token != "" && !authenticated(r.Header.Values("Authorization"), expected) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || contentType != "application/json" {
			http.Error(w, "Expected application/json", http.StatusUnsupportedMediaType)
			return
		}
		frame, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxFrame))
		if err != nil {
			var limit *http.MaxBytesError
			if errors.As(err, &limit) {
				http.Error(w, "Request too large", http.StatusRequestEntityTooLarge)
			} else {
				http.Error(w, "Cannot read request", http.StatusBadRequest)
			}
			return
		}
		response := s.dispatch(r.Context(), frame, r.Header)
		if r.Context().Err() != nil {
			return
		}
		if response == nil {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		if response.notification {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if response.Error != nil {
			status := http.StatusBadRequest
			if response.Error.Code == -32601 {
				status = http.StatusNotFound
			}
			w.WriteHeader(status)
		}
		_ = json.NewEncoder(w).Encode(response)
	})
}
