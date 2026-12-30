package main

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/danielwijaya93/quartz-mail/internal/server"
)

func main() {
	cfg, exitOK, err := server.LoadConfig(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if exitOK {
		return
	}

	if len(cfg.AllowedTailnetUsers) == 0 {
		fmt.Fprintf(
			os.Stderr,
			"WARNING: no --allowed-tailnet-users / QUARTZ_MAIL_ALLOWED_TAILNET_USERS configured: tailnet-auto mode lets ANY device/user on the tailnet read and send as %s. Restrict Tailscale Serve ACLs accordingly, or set allowed tailnet logins.\n",
			cfg.JmapUsername,
		)
	}

	app := server.New(cfg)
	addr := net.JoinHostPort(cfg.Host, fmt.Sprintf("%d", cfg.Port))
	httpSrv := &http.Server{
		Addr:              addr,
		Handler:           app,
		ReadHeaderTimeout: 10 * time.Second,
		// Critical: keep WriteTimeout 0 so SSE event streams never time out.
		WriteTimeout: 0,
		IdleTimeout:  120 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if cfg.StatusSocketPath != "" {
		go func() {
			if err := server.StartStatusSocketWithServer(ctx, cfg, app.StatusServer()); err != nil {
				fmt.Fprintf(os.Stderr, "status socket error: %v\n", err)
			}
		}()
		fmt.Printf("quartz-mail status socket listening on %s\n", cfg.StatusSocketPath)
	}

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutdownCtx)
	}()

	displayPath := cfg.BasePath
	if displayPath == "" {
		displayPath = "/"
	}
	fmt.Printf("quartz-mail listening on http://%s%s\n", addr, displayPath)

	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
