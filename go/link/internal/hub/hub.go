// Package hub matches one public ingress to one enrolled Mac. No destination
// address, port or command supplied by a client is ever dialled here.
package hub

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"runweave.dev/link/internal/stream"
	"runweave.dev/link/internal/wire"
)

type Config struct {
	Device       string `json:"deviceId"`
	PublicOrigin string `json:"publicOrigin"`
	TokenHash    string `json:"credentialHash"`
	ControlAddr  string `json:"controlAddr"`
	IngressAddr  string `json:"ingressAddr"`
	Cert         string `json:"certificate"`
	Key          string `json:"key"`
}

type session struct {
	ctx        context.Context
	cancel     context.CancelFunc
	control    *websocket.Conn
	generation string
	mu         sync.Mutex
	pending    map[string]chan *websocket.Conn
}

type Hub struct {
	ctx          context.Context
	device, host string
	digest       []byte
	slots        chan struct{}
	mu           sync.Mutex
	current      *session
}

func Serve(parent context.Context, cfg Config) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	origin, err := wire.Origin(cfg.PublicOrigin)
	digest, errHash := hex.DecodeString(cfg.TokenHash)
	if err != nil || errHash != nil || len(digest) != sha256.Size || cfg.Device == "" || cfg.ControlAddr == "" || cfg.IngressAddr == "" {
		return errors.New("invalid Hub enrollment")
	}
	pair, err := tls.LoadX509KeyPair(cfg.Cert, cfg.Key)
	if err != nil {
		return err
	}
	control, err := net.Listen("tcp", cfg.ControlAddr)
	if err != nil {
		return err
	}
	defer control.Close()
	ingress, err := net.Listen("tcp", cfg.IngressAddr)
	if err != nil {
		return err
	}
	defer ingress.Close()
	h := &Hub{ctx: ctx, device: cfg.Device, host: origin.Host, digest: digest, slots: make(chan struct{}, wire.MaxStreams)}
	server := &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 8192,
		TLSConfig:    &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}},
		TLSNextProto: map[string]func(*http.Server, *tls.Conn, http.Handler){}}
	defer server.Close()
	result := make(chan error, 2)
	go func() { result <- server.ServeTLS(control, "", "") }()
	go func() {
		for {
			conn, e := ingress.Accept()
			if e != nil {
				result <- e
				return
			}
			h.mu.Lock()
			s := h.current
			h.mu.Unlock()
			if s == nil {
				conn.Close()
				continue
			}
			select {
			case h.slots <- struct{}{}:
				go func() { defer func() { <-h.slots }(); s.forward(conn) }()
			default:
				conn.Close()
			}
		}
	}()
	select {
	case <-ctx.Done():
		return nil
	case err := <-result:
		return err
	}
}

func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	sum := sha256.Sum256([]byte(token))
	if !ok || len(token) < 32 || subtle.ConstantTimeCompare(sum[:], h.digest) != 1 || r.Method != "GET" || r.URL.RawQuery != "" || r.Header.Get("Origin") != "" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	switch r.URL.Path {
	case wire.Control:
		h.control(w, r)
	case wire.Stream:
		h.acceptStream(w, r)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func (h *Hub) control(w http.ResponseWriter, r *http.Request) {
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(4096)
	var hello wire.Message
	timeout, stop := context.WithTimeout(h.ctx, 5*time.Second)
	err = wsjson.Read(timeout, c, &hello)
	stop()
	if err != nil || hello.Type != "hello" || hello.Device != h.device || hello.Version != wire.Version {
		return
	}
	ctx, cancel := context.WithCancel(h.ctx)
	defer cancel()
	s := &session{ctx: ctx, cancel: cancel, control: c, generation: wire.ID(), pending: make(map[string]chan *websocket.Conn)}
	// Serialize publication with ready so a new stream never overtakes it.
	h.mu.Lock()
	err = wire.Write(ctx, c, wire.Message{Type: "ready", Version: wire.Version, Generation: s.generation, PublicHost: h.host})
	if err == nil {
		if h.current != nil {
			h.current.cancel()
		}
		h.current = s
	}
	h.mu.Unlock()
	if err != nil {
		return
	}
	defer func() {
		h.mu.Lock()
		if h.current == s {
			h.current = nil
		}
		h.mu.Unlock()
	}()
	go wire.Heartbeat(ctx, c)
	for {
		var m wire.Message
		if wsjson.Read(ctx, c, &m) != nil {
			return
		}
		if m.Type == "open_failed" && m.Generation == s.generation {
			if ticket := s.take(m.ID); ticket != nil {
				close(ticket)
			}
		}
	}
}

func (s *session) take(id string) chan *websocket.Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	ticket := s.pending[id]
	delete(s.pending, id)
	return ticket
}

func (h *Hub) acceptStream(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	s := h.current
	h.mu.Unlock()
	if s == nil || r.Header.Get(wire.Generation) != s.generation {
		w.WriteHeader(http.StatusConflict)
		return
	}
	ticket := s.take(r.Header.Get(wire.StreamID))
	if ticket == nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		close(ticket)
		return
	}
	select {
	case ticket <- c:
	case <-s.ctx.Done():
		c.CloseNow()
	case <-time.After(wire.OpenTimeout):
		c.CloseNow()
	}
}

func (s *session) forward(client net.Conn) {
	defer client.Close()
	id := wire.ID()
	ticket := make(chan *websocket.Conn)
	s.mu.Lock()
	if len(s.pending) >= 8 {
		s.mu.Unlock()
		return
	}
	s.pending[id] = ticket
	s.mu.Unlock()
	defer s.take(id)
	ready, cancel := context.WithTimeout(s.ctx, wire.OpenTimeout)
	defer cancel()
	if wire.Write(ready, s.control, wire.Message{Type: "open", Generation: s.generation, ID: id}) != nil {
		return
	}
	select {
	case <-ready.Done():
		return
	case ws := <-ticket:
		if ws != nil {
			stream.Pipe(s.ctx, client, ws)
		}
	}
}
