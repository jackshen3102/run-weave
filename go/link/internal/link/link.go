// Package link runs only on the Mac. Hub traffic cannot choose a target.
package link

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"runweave.dev/link/internal/stream"
	"runweave.dev/link/internal/wire"
)

type Config struct {
	Type        string `json:"type"`
	Version     int    `json:"v"`
	Instance    string `json:"instanceId"`
	Device      string `json:"deviceId"`
	Hub         string `json:"hubOrigin"`
	Public      string `json:"publicOrigin"`
	Backend     string `json:"backendOrigin"`
	TokenFile   string `json:"credentialRef"`
	Certificate string `json:"certificateRef"`
	Key         string `json:"keyRef"`
	LAN         string `json:"lanOrigin,omitempty"`
	HubCA       string `json:"hubCA,omitempty"`
}
type Report func(state, generation, pin string)
type connector struct {
	Config
	client *http.Client
	token  string
	cert   tls.Certificate
	target *url.URL
	public *url.URL
	pin    string
	report Report
}

func Run(ctx context.Context, c Config, report Report) error {
	target, e := url.Parse(c.Backend)
	public, ep := wire.Origin(c.Public)
	_, eh := wire.Origin(c.Hub)
	if e != nil || ep != nil || eh != nil || target.Hostname() != "127.0.0.1" || target.Port() == "" || c.Backend != "http://"+target.Host || c.Device == "" || c.Version != wire.Version || c.Type != "start" || c.Instance == "" {
		return errors.New("configuration")
	}
	for _, p := range []string{c.TokenFile, c.Key} {
		st, err := os.Lstat(p)
		if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 || st.Size() > 65536 {
			return errors.New("private_file")
		}
	}
	b, err := os.ReadFile(c.TokenFile)
	token := strings.TrimSpace(string(b))
	if err != nil || len(token) < 32 || strings.ContainsAny(token, " \r\n\t") {
		return errors.New("credential")
	}
	pair, err := tls.LoadX509KeyPair(c.Certificate, c.Key)
	if err != nil {
		return errors.New("keypair")
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil || leaf.VerifyHostname(public.Hostname()) != nil || time.Now().Before(leaf.NotBefore) || time.Now().After(leaf.NotAfter) {
		return errors.New("certificate")
	}
	digest := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
	trust := &tls.Config{MinVersion: tls.VersionTLS12}
	if c.HubCA != "" {
		ca, err := os.ReadFile(c.HubCA)
		trust.RootCAs = x509.NewCertPool()
		if err != nil || !trust.RootCAs.AppendCertsFromPEM(ca) {
			return errors.New("hub_ca")
		}
	}
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: trust}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	l := &connector{c, client, token, pair, target, public, base64.RawURLEncoding.EncodeToString(digest[:]), report}
	if c.LAN != "" {
		local, err := wire.Origin(c.LAN)
		if err != nil || local.Port() == "" || local.Port() == "0" || !net.ParseIP(local.Hostname()).To4().IsPrivate() || local.Host == public.Host {
			return errors.New("lan_configuration")
		}
		lanCtx, stop := context.WithCancel(ctx)
		defer stop()
		go l.serveLAN(lanCtx, local)
	}
	wait := time.Second
	for ctx.Err() == nil {
		report("connecting", "", l.pin)
		started := time.Now()
		if err := l.connect(ctx); err != nil {
			return err
		}
		if ctx.Err() != nil {
			break
		}
		if time.Since(started) > time.Minute {
			wait = time.Second
		}
		report("offline", "", l.pin)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait/2 + rand.N(wait/2)):
			wait = min(2*wait, 30*time.Second)
		}
	}
	return nil
}

func (l *connector) dial(ctx context.Context, path string, h http.Header) (*websocket.Conn, *http.Response, error) {
	h.Set("Authorization", "Bearer "+l.token)
	return websocket.Dial(ctx, "wss"+strings.TrimPrefix(l.Hub, "https")+path, &websocket.DialOptions{HTTPClient: l.client, HTTPHeader: h})
}

// Feed the HTTPS server in memory, without exposing a listener on any Mac interface.
type inbound struct {
	ctx  context.Context
	next chan net.Conn
}

func (i inbound) Accept() (net.Conn, error) {
	select {
	case c := <-i.next:
		return c, nil
	case <-i.ctx.Done():
		return nil, net.ErrClosed
	}
}
func (i inbound) Close() error   { return nil }
func (i inbound) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }

func (l *connector) connect(parent context.Context) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	hello, done := context.WithTimeout(ctx, 8*time.Second)
	defer done()
	control, response, err := l.dial(hello, wire.Control, http.Header{})
	if err != nil {
		if response != nil && response.StatusCode == http.StatusForbidden {
			return errors.New("enrollment_rejected")
		}
		return nil
	}
	defer control.CloseNow()
	control.SetReadLimit(4096)
	if wire.Write(hello, control, wire.Message{Type: "hello", Version: wire.Version, Device: l.Device}) != nil {
		return nil
	}
	var ready wire.Message
	if wsjson.Read(hello, control, &ready) != nil {
		return nil
	}
	done()
	if ready.Type != "ready" || ready.Version != wire.Version || ready.PublicHost != l.public.Host || ready.Generation == "" {
		return errors.New("hub_identity")
	}
	q := inbound{ctx, make(chan net.Conn)}
	var verified sync.Once
	server := &http.Server{ReadHeaderTimeout: 8 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 16384,
		TLSConfig:    &tls.Config{Certificates: []tls.Certificate{l.cert}, MinVersion: tls.VersionTLS12},
		TLSNextProto: map[string]func(*http.Server, *tls.Conn, http.Handler){},
		Handler:      gateway(l.target, l.public.Host, func() { verified.Do(func() { l.report("verified", ready.Generation, l.pin) }) }),
		BaseContext:  func(net.Listener) context.Context { return ctx },
	}
	// Stop Accept before closing the HTTP server, including hijacked WS connections.
	var wg sync.WaitGroup
	defer func() { cancel(); server.Close(); wg.Wait() }()
	go func() { _ = server.ServeTLS(q, "", ""); cancel() }()
	go wire.Heartbeat(ctx, control)
	l.report("ready", ready.Generation, l.pin)
	slots := make(chan struct{}, wire.MaxStreams)
	for {
		var m wire.Message
		if wsjson.Read(ctx, control, &m) != nil {
			return nil
		}
		if m.Type != "open" || m.Generation != ready.Generation || len(m.ID) != 32 {
			continue
		}
		select {
		case slots <- struct{}{}:
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer func() { <-slots }()
				l.open(ctx, q, control, m)
			}()
		default:
			m.Type = "open_failed"
			_ = wire.Write(ctx, control, m)
		}
	}
}

func (l *connector) open(ctx context.Context, q inbound, control *websocket.Conn, m wire.Message) {
	t, done := context.WithTimeout(ctx, wire.OpenTimeout)
	defer done()
	ws, _, err := l.dial(t, wire.Stream, http.Header{wire.Generation: {m.Generation}, wire.StreamID: {m.ID}})
	if err != nil {
		m.Type = "open_failed"
		_ = wire.Write(ctx, control, m)
		return
	}
	defer ws.CloseNow()
	// net/http interrupts a pending read during a WebSocket upgrade.
	// A deadline on websocket.NetConn would destroy the outer WSS. Keep
	// those transient HTTP deadlines on the server side of a net.Pipe.
	server, transport := net.Pipe()
	defer server.Close()
	defer transport.Close()
	select {
	case q.next <- server:
	case <-t.Done():
		return
	}
	done()
	stream.Pipe(ctx, transport, ws)
}
