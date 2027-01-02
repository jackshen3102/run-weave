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
	done := make(chan bool, 2)
	copyTo := func(dst, src net.Conn) {
		_, err := io.CopyBuffer(dst, src, make([]byte, 32<<10))
		done <- dst == peer && err == nil
	}
	go copyTo(client, peer)
	go copyTo(peer, client)
	var sentEOF bool
	select {
	case <-ctx.Done():
	case sentEOF = <-done:
	}
	client.Close()
	// After clean outbound EOF, let the far end consume the last TLS records
	// before tearing down WSS. Cancellation and broken streams still abort.
	if sentEOF && ctx.Err() == nil {
		ws.Close(websocket.StatusNormalClosure, "")
	} else {
		ws.CloseNow()
	}
	peer.Close()
}
