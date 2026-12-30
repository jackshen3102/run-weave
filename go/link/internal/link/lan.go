package link

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/url"
	"time"
)

// Bind only the explicitly enrolled RFC 1918 address. The Hub never controls
// this listener. A Wi-Fi change must not stop the public connection.
func (l *connector) serveLAN(ctx context.Context, local *url.URL) {
	for ctx.Err() == nil {
		listener, err := net.Listen("tcp4", local.Host)
		if err == nil {
			server := &http.Server{
				Handler:           gateway(l.target, local.Host, func() {}),
				TLSConfig:         &tls.Config{Certificates: []tls.Certificate{l.cert}, MinVersion: tls.VersionTLS12},
				TLSNextProto:      map[string]func(*http.Server, *tls.Conn, http.Handler){},
				ReadHeaderTimeout: 8 * time.Second, ReadTimeout: 30 * time.Second,
				IdleTimeout: 90 * time.Second, MaxHeaderBytes: 16384,
				BaseContext: func(net.Listener) context.Context { return ctx },
			}
			stop := context.AfterFunc(ctx, func() { server.Close() })
			_ = server.ServeTLS(listener, "", "")
			stop()
			listener.Close()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(15 * time.Second):
		}
	}
}
