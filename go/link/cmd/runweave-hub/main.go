package main

import (
	"context"
	"encoding/json"
	"log"
	"os"
	"os/signal"
	"syscall"

	"runweave.dev/link/internal/hub"
)

func main() {
	if len(os.Args) != 2 {
		log.Fatal("usage: runweave-hub /path/to/hub.json")
	}
	f, err := os.Open(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	var cfg hub.Config
	d := json.NewDecoder(f)
	d.DisallowUnknownFields()
	if err = d.Decode(&cfg); err != nil {
		log.Fatal(err)
	}
	f.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err = hub.Serve(ctx, cfg); err != nil {
		log.Fatal(err)
	}
}
