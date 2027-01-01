package link

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strings"
)

// Keep the authenticated mobile surface narrow. In particular no generic proxy,
// password login, browser control, settings, or local-only management APIs.
var fixed = map[string]string{
	"POST /api/connection/probe":               "",
	"GET /api/auth/verify":                     "",
	"POST /api/auth/refresh":                   "",
	"POST /api/auth/logout":                    "",
	"GET /api/app/home/overview":               "",
	"GET /api/attention/slots":                 "",
	"POST /api/app/home/conversation-previews": "",
	"POST /api/app/home/branch-status":         "",
	"POST /api/terminal/events/ws-ticket":      "",
	"GET /ws/terminal":                         "terminalSessionId token resumeClientId resumeStreamId resumeOffset cols rows",
	"GET /ws/terminal-events":                  "token after deviceStatus",
}
var sessionRoute = regexp.MustCompile(`^/api/terminal/session/[a-zA-Z0-9_-]+(/.*)?$`)
var focusPanel = regexp.MustCompile(`^/panels/[a-zA-Z0-9_-]+$`)
var acknowledgement = regexp.MustCompile(`^\{"acknowledgedCompletionRevision":[0-9]+\}$`)
var actions = map[string]string{
	"GET ": "includeScrollback", "GET /history": "", "GET /scrollback/ansi": "panelId",
	"GET /conversation": "panelId expectedThreadId metricsOnly", "GET /panels": "",
	"GET /questions": "panelId", "POST /completion-viewed": "",
	"GET /agent-settings": "", "POST /ws-ticket": "", "POST /input": "", "POST /interrupt": "",
}

// Opening an attention item first focuses its pane, then acknowledges the
// revision. PATCH on the session also edits project, alias and panel metadata,
// so only forward the exact single-field JSON emitted by the mobile client.
func terminalPatch(r *http.Request, suffix string) bool {
	focus := focusPanel.MatchString(suffix)
	if (!focus && suffix != "") || r.URL.RawQuery != "" || r.Header.Get("Upgrade") != "" ||
		!strings.EqualFold(strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]), "application/json") ||
		r.Header.Get("Content-Encoding") != "" || r.Body == nil {
		return false
	}
	// Swift escapes UUID hyphens. Do not accept encoded separators or
	// alternate spellings of the route itself.
	if raw := r.URL.RawPath; raw != "" {
		if !focus || strings.NewReplacer("%2D", "-", "%2d", "-").Replace(raw) != r.URL.Path {
			return false
		}
		r.URL.RawPath = ""
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1025))
	if err != nil || len(body) > 1024 {
		return false
	}
	var compact bytes.Buffer
	if json.Compact(&compact, body) != nil {
		return false
	}
	if focus && compact.String() != `{"focus":true}` || !focus && !acknowledgement.Match(compact.Bytes()) {
		return false
	}
	r.Body.Close()
	r.Body = io.NopCloser(bytes.NewReader(body))
	return true
}

func allowed(r *http.Request) bool {
	p := r.URL.Path
	if r.URL.IsAbs() || strings.Contains(p, "%") || r.Header.Get("Origin") != "" {
		return false
	}
	if r.Method == http.MethodPatch {
		sub := sessionRoute.FindStringSubmatch(p)
		return sub != nil && terminalPatch(r, sub[1])
	}
	if r.URL.RawPath != "" {
		return false
	}
	fields, ok := fixed[r.Method+" "+p]
	if !ok {
		sub := sessionRoute.FindStringSubmatch(p)
		if sub == nil {
			return false
		}
		fields, ok = actions[r.Method+" "+sub[1]]
		if !ok {
			return false
		}
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return false
	}
	for k, v := range q {
		if len(v) != 1 || k == "" || strings.ContainsAny(k, " \t\n") || !strings.Contains(" "+fields+" ", " "+k+" ") {
			return false
		}
	}
	if strings.HasPrefix(p, "/ws/") {
		return strings.EqualFold(r.Header.Get("Upgrade"), "websocket") && q.Get("token") != ""
	}
	return r.Header.Get("Upgrade") == ""
}

func gateway(target *url.URL, public string, verified func()) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			h := p.Out.Header
			for name := range h {
				switch http.CanonicalHeaderKey(name) {
				case "Authorization", "Content-Type", "Accept", "Accept-Encoding", "Connection", "Upgrade",
					"Sec-Websocket-Key", "Sec-Websocket-Version", "Sec-Websocket-Protocol", "Sec-Websocket-Extensions",
					"X-Connection-Id", "X-Connection-Attempt-Id", "X-Auth-Client", "User-Agent":
				default:
					delete(h, name)
				}
			}
			h.Set("X-Forwarded-Proto", "https")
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
		r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
		proxy.ServeHTTP(w, r)
	})
}
