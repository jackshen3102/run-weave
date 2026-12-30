package link

import (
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
var actions = map[string]string{
	"GET ": "includeScrollback", "GET /history": "", "GET /scrollback/ansi": "panelId",
	"GET /conversation": "panelId expectedThreadId metricsOnly", "GET /panels": "",
	"GET /agent-settings": "", "POST /ws-ticket": "", "POST /input": "", "POST /interrupt": "",
}

func allowed(r *http.Request) bool {
	p := r.URL.Path
	if r.URL.IsAbs() || r.URL.RawPath != "" || strings.Contains(p, "%") || r.Header.Get("Origin") != "" {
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
