package link

import (
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

// Link enforces the transport boundary. Backend owns authorization, query
// contracts and body limits for every authenticated API, just as on LAN.
func preAuth(r *http.Request) bool {
	return r.Method == http.MethodPost && r.URL.RawQuery == "" &&
		(r.URL.Path == "/api/connection/probe" || r.URL.Path == "/api/auth/refresh")
}

func allowed(r *http.Request) bool {
	p := r.URL.Path
	if r.URL.IsAbs() || r.URL.Host != "" || strings.Contains(p, "\\") || strings.ContainsRune(p, 0) {
		return false
	}
	for segment := range strings.SplitSeq(p, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}
	// Browser subresources can carry Origin. They are scoped by a preview
	// ticket, never cookies or the app's access token.
	if strings.HasPrefix(r.URL.EscapedPath(), "/html-preview/") || strings.HasPrefix(r.URL.EscapedPath(), "/video-preview/") {
		return (r.Method == http.MethodGet || r.Method == http.MethodHead) && r.ContentLength == 0 && r.Header.Get("Upgrade") == ""
	}
	if len(r.Header.Values("Origin")) != 0 {
		return false
	}
	if upgrade := r.Header.Get("Upgrade"); upgrade != "" {
		if r.Method != http.MethodGet || r.ContentLength != 0 || !strings.EqualFold(upgrade, "websocket") || r.URL.RawPath != "" {
			return false
		}
		switch p {
		case "/ws/terminal", "/ws/terminal-events":
			return r.URL.Query().Get("token") != ""
		case "/ws/browser-local":
			return r.URL.RawQuery == "" && strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ")
		}
		return false
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return false
	}
	// Keep the namespace literal. Swift percent-encodes punctuation inside
	// resource IDs (including UUIDs and worktree IDs); forward those untouched.
	api, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/")
	domain, _, _ := strings.Cut(api, "/")
	if !ok || domain == "" || strings.Contains(domain, "%") {
		return false
	}
	switch strings.ToLower(domain) {
	case "local", "server":
		return false
	case "auth":
		return preAuth(r) || (r.URL.RawQuery == "" &&
			(r.Method == http.MethodGet && p == "/api/auth/verify" ||
				r.Method == http.MethodPost && p == "/api/auth/logout"))
	}
	return true
}

func gateway(target *url.URL, public string, verified func()) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			p.Out.URL.RawQuery = p.In.URL.RawQuery
			h := p.Out.Header
			for name := range h {
				switch http.CanonicalHeaderKey(name) {
				case "Authorization", "Content-Type", "Accept", "Accept-Encoding", "Connection", "Upgrade",
					"Sec-Websocket-Key", "Sec-Websocket-Version", "Sec-Websocket-Protocol", "Sec-Websocket-Extensions",
					"Idempotency-Key", "X-Runweave-Task-Context-Version", "X-Runweave-Installation-Id",
					"Range", "If-Range", "X-Connection-Id", "X-Connection-Attempt-Id", "X-Auth-Client", "User-Agent":
				default:
					delete(h, name)
				}
			}
			// A loopback hop must never confer local-only permissions.
			h.Set("X-Forwarded-Proto", "https")
			if strings.HasPrefix(p.In.URL.Path, "/api/") && !preAuth(p.In) {
				h.Set("X-Runweave-Link", "1")
			}
		},
		ModifyResponse: func(r *http.Response) error {
			r.Header.Del("Set-Cookie")
			if r.StatusCode >= 300 && r.StatusCode < 400 {
				return errors.New("redirect blocked")
			}
			if r.Request.URL.Path == "/api/auth/verify" && r.StatusCode == 200 {
				verified()
			}
			return nil
		},
		ErrorLog: log.New(io.Discard, "", 0),
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Host, public) || !allowed(r) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if preAuth(r) {
			if r.ContentLength > 16<<10 {
				w.WriteHeader(http.StatusRequestEntityTooLarge)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
		}
		proxy.ServeHTTP(w, r)
	})
}
