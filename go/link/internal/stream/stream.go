// Package stream transports TLS records unchanged. Backpressure propagates
// to the socket: no unbounded channels or user-space queues.
package stream

import (
	"context"
	"io"
	"net"

	"github.com/coder/websocket"
)

func Binary(ctx context.Context, ws *websocket.Conn) net.Conn {
	c := websocket.NetConn(ctx, ws, websocket.MessageBinary)
	ws.SetReadLimit(256 << 10)
	return c
}

func Pipe(ctx context.Context, client net.Conn, ws *websocket.Conn) {
	peer := Binary(ctx, ws)
	done := make(chan struct{}, 2)
	copyTo := func(dst, src net.Conn) {
		_, _ = io.CopyBuffer(dst, src, make([]byte, 32<<10))
		done <- struct{}{}
	}
	go copyTo(client, peer)
	go copyTo(peer, client)
	select {
	case <-ctx.Done():
	case <-done:
	}
	// A WebSocket has no TCP half-close. End both pumps as one lifetime.
	client.Close()
	ws.CloseNow()
	peer.Close()
}
