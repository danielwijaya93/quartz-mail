# Agent Guidelines & Development Workflow (`quartz-mail`)

## Identity
- **Repo**: `danielwijaya93/quartz-mail` (standalone Gmail-style JMAP webmail for Stalwart & Quartz)
- **Stack**:
  - **Production server**: zero-dependency stdlib Go BFF (`cmd/quartz-mail/`, `internal/server/`, Go 1.24) embedding `dist/client` via `//go:embed` into a single static binary (`make build-go` → `dist/quartz-mail`).
  - **Frontend**: TypeScript, React 19, Vite 6, Tailwind CSS v4, Vitest (Node 22).
  - **Dev-only server**: `src/server/` (Hono) is used for `npm run dev` HMR and Vitest proxy tests; production runs the compiled Go binary.
- **Git Author**: configured locally via git config; do not record personal email addresses, hostnames, tailnet names, home paths, or mailbox addresses in this repo.

## Verification Gate
Run before every commit / release:
```bash
npm run typecheck && npm test && npm run build && go vet ./... && go test -race ./... && make build-go
```
Run `make clean` after verifying the binary if you want to clear `internal/server/clientdist/` and `dist/quartz-mail` (both are gitignored).

## Local Dev & Deploying Updates
- **Service**: a systemd user unit (`~/.config/systemd/user/quartz-mail.service`, template in `deploy/quartz-mail.service` + optional `~/.config/quartz-mail/env` from `deploy/quartz-mail.env.example`) runs `/usr/local/bin/quartz-mail` on `127.0.0.1:8505` (`/mail`), exposed over Tailscale Serve or a reverse proxy. Keep the bind on loopback, set `QUARTZ_MAIL_ALLOWED_TAILNET_USERS` to the owners' tailnet logins, and enable `loginctl enable-linger "$USER"` on headless hosts.
- **Credentials**: `~/.quartz/channels/jmap.password` (`0600`, enforced at startup in `internal/server/config.go`) — never print or commit secrets.
- **Fast local update (no GitHub Release needed)**:
  ```bash
  make build-go
  sudo install -m 0755 dist/quartz-mail /usr/local/bin/quartz-mail
  systemctl --user restart quartz-mail.service
  ```
- **Live dev with HMR** (runs alongside production on Vite `:5173`):
  ```bash
  PORT=8506 QUARTZ_MAIL_PASSWORD_FILE=~/.quartz/channels/jmap.password npm run dev
  ```

## Cutting a Release (for Quartz users & GitHub Releases)
1. Bump `"version"` in `package.json`, fallback `AppVersion` in `internal/server/config.go`, and `APP_VERSION` in `src/server/config.ts`.
2. Pass the verification gate, commit, and push `main`.
3. Tag and push:
   ```bash
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```
   GitHub Actions (`.github/workflows/release.yml`) injects `AppVersion` via `-ldflags "-X github.com/danielwijaya93/quartz-mail/internal/server.AppVersion=..."`, cross-compiles `quartz-mail-{linux-x64,linux-arm64,darwin-arm64}` + `SHA256SUMS.txt` on `ubuntu-latest`, and publishes the GitHub Release.
4. Any machine running the released binary updates via `install.sh` (or manual checksum-verified download against `SHA256SUMS.txt`; never install an unverified binary):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/danielwijaya93/quartz-mail/main/install.sh | sudo sh
   systemctl --user restart quartz-mail.service
   ```

## Architecture & Security Invariants (Do Not Break)
- **BFF Auth & CSRF** (`internal/server/auth.go`, `internal/server/config.go`): the BFF injects Basic Auth server-side for the single configured mailbox, so *who may use the BFF* is gated by `TailnetIdentityMiddleware` (`Tailscale-User-Login` must be in `QUARTZ_MAIL_ALLOWED_TAILNET_USERS` when configured); all mutating BFF routes must enforce `Origin` / `Sec-Fetch-Site: same-origin` and `Content-Type: application/json` on `/api/jmap/api`. The password file must be `0600` (enforced in `internal/server/config.go`).
- **Attachment XSS Protection** (`internal/server/proxy.go`, `internal/server/mime.go`): Validate `:accountId` / `:blobId` path tokens, set `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox; default-src 'none'`, and only serve safe inline MIME types (`png/jpeg/gif/webp/pdf/text/plain`) — never inline `text/html` or `image/svg+xml`.
- **HTML Email Isolation** (`src/client/utils/sanitize.ts`, `MessageCard.tsx`): Render sanitized HTML in a sandboxed `<iframe>` *without* `allow-same-origin`/`allow-scripts` (the only permitted script is our SHA-256-pinned height reporter; resize via validated `postMessage`, never `contentDocument`), block remote images by default with opt-in toggle, resolve `cid:` inline images, and never collapse arbitrary Markdown `<blockquote>` elements.
- **RFC 8621 Send & Threading** (`src/client/jmap/compose.ts`): Create outgoing messages in `drafts` (`$draft`) and move to `sent` via `EmailSubmission/set`'s `onSuccessUpdateEmail` with a real `identityId`; strip `< >` from `inReplyTo`/`references` (capped at 20); never auto-retry `*/set`.
- **SSE Stability** (`cmd/quartz-mail/main.go`, `internal/server/proxy.go`): Keep `WriteTimeout: 0` on the Go `http.Server`, flush `: connected\n\n` immediately on stream start, and abort upstream fetches on client disconnect (`r.Context()`).
