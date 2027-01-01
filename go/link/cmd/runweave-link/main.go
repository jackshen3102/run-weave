package main

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"os/signal"
	"syscall"

	"runweave.dev/link/internal/link"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	input := bufio.NewScanner(os.Stdin)
	var cfg link.Config
	if !input.Scan() || json.Unmarshal(input.Bytes(), &cfg) != nil {
		os.Exit(2)
	}
	go func() {
		// This is a single-owner control pipe. Any further command or EOF stops Link.
		input.Scan()
		stop()
	}()
	report := func(state, generation, pin string) {
		b, _ := json.Marshal(map[string]any{"v": 1, "instanceId": cfg.Instance, "state": state, "generation": generation, "tlsSpkiSha256": pin})
		if _, err := os.Stdout.Write(append(b, '\n')); err != nil {
			stop()
		}
	}
	if err := link.Run(ctx, cfg, report); err != nil {
		report("failed:"+err.Error(), "", "")
		os.Exit(2)
	}
}
