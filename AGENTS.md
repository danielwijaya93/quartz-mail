# Agent Guidelines & Development Workflow (`quartz-mail`)

## Identity
- **Repo**: `danielwijaya93/quartz-mail` (standalone Gmail-style JMAP webmail for Stalwart & Quartz)
- **Stack**: TypeScript, React 19, Vite 6, Tailwind CSS v4, Hono BFF, Vitest, Bun standalone binary (`bun build --compile`)
- **Git Author**: `User <37643906+danielwijaya93@users.noreply.github.com>`

## Verification Gate
Run before every commit / release:
```bash
npm run typecheck && npm test && npm run build
```

## Local Dev & Deploying Updates on `laptop`
- **Live service**: `~/.config/systemd/user/quartz-mail.service` runs `/usr/local/bin/quartz-mail` on `127.0.0.1:8505` (`/mail`), exposed over Tailscale Serve at `https://laptop.tail999.ts.net/mail/`.
- **Credentials**: `~/.quartz/channels/webmail.password` (`0600`) — never print or commit secrets.
- **Fast local update (no GitHub Release needed)**:
  ```bash
  BUN_BIN=~/.bun/bin/bun npm run build:binary
  sudo install -m 0755 dist/quartz-mail /usr/local/bin/quartz-mail
  systemctl --user restart quartz-mail.service
  ```
- **Live dev with HMR** (runs alongside production on Vite `:5173`):
  ```bash
  PORT=8506 QUARTZ_MAIL_PASSWORD_FILE=~/.quartz/channels/webmail.password npm run dev
  ```

## Cutting a Release (for Quartz users & GitHub Releases)
1. Bump `"version"` in `package.json` and `APP_VERSION` in `src/server/config.ts`.
2. Pass the verification gate, commit, and push `main`.
3. Tag and push:
   ```bash
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```
   GitHub Actions (`.github/workflows/release.yml`) cross-compiles `quartz-mail-{linux-x64,linux-arm64,darwin-arm64}` + `SHA256SUMS.txt` on `ubuntu-latest` (~50s) and publishes the GitHub Release.
4. Any machine running the released binary updates via:
   ```bash
   sudo curl -fsSL https://github.com/danielwijaya93/quartz-mail/releases/latest/download/quartz-mail-linux-x64 -o /usr/local/bin/quartz-mail.tmp \
     && sudo chmod 0755 /usr/local/bin/quartz-mail.tmp \
     && sudo mv /usr/local/bin/quartz-mail.tmp /usr/local/bin/quartz-mail \
     && systemctl --user restart quartz-mail.service
   ```

## Architecture & Security Invariants (Do Not Break)
- **BFF Auth & CSRF** (`src/server/auth.ts`): `tailnet-auto` injects Basic Auth server-side; all mutating BFF routes must enforce `Origin` / `Sec-Fetch-Site: same-origin` and `Content-Type: application/json` on `/api/jmap/api`.
- **Attachment XSS Protection** (`src/server/jmap-proxy.ts`): Validate `:accountId` / `:blobId` path tokens, set `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox; default-src 'none'`, and only serve safe inline MIME types (`png/jpeg/gif/webp/pdf/text/plain`) — never inline `text/html` or `image/svg+xml`.
- **HTML Email Isolation** (`src/client/utils/sanitize.ts`, `MessageCard.tsx`): Render sanitized HTML in a no-script sandboxed `<iframe>` (`script-src 'none'`), block remote images by default with opt-in toggle, resolve `cid:` inline images, and never collapse arbitrary Markdown `<blockquote>` elements.
- **RFC 8621 Send & Threading** (`src/client/jmap/compose.ts`): Create outgoing messages in `drafts` (`$draft`) and move to `sent` via `EmailSubmission/set`'s `onSuccessUpdateEmail` with a real `identityId`; strip `< >` from `inReplyTo`/`references` (capped at 20); never auto-retry `*/set`.
- **SSE Stability** (`src/server/index.ts`, `jmap-proxy.ts`): Keep `idleTimeout: 0` (Bun) / `requestTimeout = 0` (Node), flush `: connected\n\n` immediately on stream start, and abort upstream fetches on client disconnect.
