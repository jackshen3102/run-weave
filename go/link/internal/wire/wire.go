// Package wire defines the private v1 Hub–Link protocol. It never carries
// application credentials in control frames or in WebSocket URLs.
package wire

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

const (
	Version     = 1
	Control     = "/v1/link/control"
	Stream      = "/v1/link/stream"
	Generation  = "X-Runweave-Generation"
	StreamID    = "X-Runweave-Stream"
	MaxStreams  = 32
	OpenTimeout = 1500 * time.Millisecond
)

type Message struct {
	Type       string `json:"type"`
	Version    int    `json:"v,omitempty"`
	Device     string `json:"deviceId,omitempty"`
	Generation string `json:"generation,omitempty"`
	PublicHost string `json:"publicHost,omitempty"`
	ID         string `json:"streamId,omitempty"`
}

func ID() string {
	var b [16]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func Origin(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || raw != "https://"+u.Host || strings.Contains(u.Host, "%") {
		return nil, errors.New("expected HTTPS origin")
	}
	return u, nil
}

func Write(ctx context.Context, c *websocket.Conn, m Message) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return wsjson.Write(ctx, c, m)
}

// The caller continuously reads, which is what lets Ping observe pongs.
func Heartbeat(ctx context.Context, c *websocket.Conn) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	defer c.CloseNow()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			deadline, cancel := context.WithTimeout(ctx, 15*time.Second)
			err := c.Ping(deadline)
			cancel()
			if err != nil {
				return
			}
		}
	}
}
