# Quartz Mail

A fast, modern, Gmail-style webmail client for **Stalwart (RFC 8620 / RFC 8621 JMAP)** built with React 19, Vite 6, Tailwind CSS v4, and a zero-dependency **stdlib Go BFF** (`cmd/quartz-mail`, `internal/server/`) that embeds the compiled frontend into a single static binary.

## Features
- **Gmail-style single-row thread list** with participant shorthand (`quartz`, `me`, custom aliases), message count, Subject + 1-line body snippet, attachment indicator, and hover quick actions.
- **In-place Gmail-style conversation view** (no tabs or popup windows): collapsed older message cards with 1-line snippets, expanded latest/unread messages, lazy body loading, conservative `•••` quote collapsing, and inline Reply / Reply All / Forward, plus click-to-edit inline drafting for existing drafts.
- **Sandboxed HTML rendering:** DOMPurify + no-script sandboxed `<iframe>` (`ResizeObserver` auto-sizing), `cid:` inline image resolution, remote-image blocking with opt-in toggle, and attachment preview `<dialog>`.
- **Markdown-first composer:** Sends proper `multipart/alternative` (`text/plain` + `text/html`) via RFC 8621 `drafts` → `EmailSubmission/set`, with shorthand recipient expansion, drag/drop/paste attachments, and cross-device server draft auto-save (for both new threads and inline replies).
- **Agent-native JMAP workflow statuses & live progress cards:** Tracks `qz-running`, `qz-needs-approval`, `qz-done`, and `qz-error` in the **Agent Status** sidebar and thread header (auto-clearing `Done`/`Error` on Archive or one-click `×` dismiss), renders live streaming `$draft · qz-progress` step checklists and inline `quartz sudo` biometric approval cards without polluting your Drafts folder, and exposes a peer-UID-checked local status socket (`--status-socket`) so local agents never touch mailbox credentials.
- **Installable PWA & native Web Push (VAPID):** Ships `manifest.webmanifest`, PNG app icons, a Service Worker (`sw.js`), and zero-dependency Go 1.24 RFC 8291 (`aes128gcm`) Web Push so Android/desktop devices receive native background notifications for agent completion and biometric approval prompts.
- **Real-time SSE updates** via Stalwart's `eventSourceUrl` with automatic reconnect, `WriteTimeout: 0`, live sidebar count sync, and `visibilitychange` resync.
- **Light & dark mode** (follows OS preference with manual override toggle), unread tab badge, and Gmail keyboard shortcuts (`?` for cheat sheet).

## Install / Upgrade

Install or upgrade the standalone Go binary (auto-detects `linux-x64`, `linux-arm64`, `darwin-arm64`, verifies `SHA256SUMS.txt`, and restarts `quartz-mail.service` if active):

```bash
curl -fsSL https://raw.githubusercontent.com/danielwijaya93/quartz-mail/main/install.sh | sudo sh
```

If you run `quartz-mail` as a systemd **user** unit, restart it after upgrading with `sudo`:

```bash
systemctl --user restart quartz-mail.service
```

<details>
<summary>Manual checksum-verified install (without piping to sh)</summary>

```bash
cd "$(mktemp -d)"
curl -fsSLO https://github.com/danielwijaya93/quartz-mail/releases/latest/download/quartz-mail-linux-x64
curl -fsSLO https://github.com/danielwijaya93/quartz-mail/releases/latest/download/SHA256SUMS.txt
grep ' quartz-mail-linux-x64$' SHA256SUMS.txt | sha256sum -c -
sudo install -m 0755 quartz-mail-linux-x64 /usr/local/bin/quartz-mail
systemctl --user restart quartz-mail.service
```

</details>

## Configuration

Every setting can be passed as a CLI flag or environment variable (CLI flags take precedence). See [`deploy/quartz-mail.env.example`](deploy/quartz-mail.env.example) for a copy-pasteable env file.

| CLI Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--host <addr>` | `HOST` | `127.0.0.1` | Bind address (keep on loopback behind Tailscale Serve / reverse proxy). |
| `--port <num>` | `PORT` | `8505` | Listen port. |
| `--base-path <path>` | `BASE_PATH` | `/mail` | URL mount prefix (`""` or `"/"` serves at root). |
| `--stalwart-url <url>` (or `--jmap-url`) | `STALWART_INTERNAL_URL` | `http://127.0.0.1:8080` | Upstream Stalwart JMAP server URL. |
| `--username <email>` | `QUARTZ_MAIL_USERNAME` | `user@example.com` | JMAP account email used for server-side Basic Auth (set explicitly in production). |
| `--password-file <path>` | `QUARTZ_MAIL_PASSWORD_FILE` | *(unset)* | Path to a `0600` file containing the JMAP password (enforced at startup; preferred over `QUARTZ_MAIL_PASSWORD`). |
| `--allowed-tailnet-users <list>` | `QUARTZ_MAIL_ALLOWED_TAILNET_USERS` | *(empty)* | Comma-separated Tailscale logins (`Tailscale-User-Login`) allowed to access the BFF. Empty = tailnet-auto (any tailnet device can act as `--username`). |
| `--default-domain <dom>` | `QUARTZ_MAIL_DEFAULT_DOMAIN` | domain of `--username` | Default domain appended to shorthand recipients without `@`. |
| `--aliases <spec>` | `QUARTZ_MAIL_ALIASES` | `quartz@<domain>`, `me` | JSON array of `{shorthand, email, label?, color?}` or comma-separated `short:email` pairs. |
| `--status-socket <path>` | `QUARTZ_MAIL_STATUS_SOCKET` | *(disabled)* | Optional local Unix socket (e.g. `/run/quartz-mail/status.sock`) for trusted local agents to update `qz-*` workflow keywords and `$draft · qz-progress` cards. |
| `--status-socket-allowed-uid <uid>` | `QUARTZ_MAIL_STATUS_SOCKET_ALLOWED_UID` | `-1` (any) | Peer UID enforced via `SO_PEERCRED` on `--status-socket` (root always permitted). |
| `--status-token-file <path>` | `QUARTZ_MAIL_STATUS_TOKEN_FILE` | *(disabled)* | Optional `0600` bearer token file enabling remote agent status/progress updates at `<base-path>/api/agent/{health,status,progress}`. |
| — | `QUARTZ_MAIL_STATE_DIR` | `/var/lib/quartz-mail` or `~/.local/share/quartz-mail` | Directory for persisting VAPID keys and Web Push subscriptions (`webpush.json`). |
| `-v`, `--version` | — | — | Print version and exit. |
| `-h`, `--help` | — | — | Print help text and exit. |

## Fresh Setup (Main Machine + Remote VPS)

1. **Stalwart JMAP server**
   Ensure Stalwart is running and reachable on loopback (default `http://127.0.0.1:8080`) with a mailbox account and app password for JMAP.

2. **Create the `0600` password file (shared with `quartz` channel)**
   ```bash
   mkdir -p ~/.quartz/channels
   printf '%s\n' '<your-jmap-app-password>' > ~/.quartz/channels/jmap.password
   chmod 600 ~/.quartz/channels/jmap.password
   ```
   The server refuses to start if the password file is group- or world-readable. If you also run `quartz` email channels on the same host, both can point to `~/.quartz/channels/jmap.password`.

3. **Install the binary**
   Use the `install.sh` one-liner above (or build from source with `make build-go` and `sudo install -m 0755 dist/quartz-mail /usr/local/bin/quartz-mail`).

4. **Install the systemd user unit & enable linger**
   ```bash
   mkdir -p ~/.config/systemd/user ~/.config/quartz-mail
   cp deploy/quartz-mail.service ~/.config/systemd/user/quartz-mail.service
   cp deploy/quartz-mail.env.example ~/.config/quartz-mail/env
   chmod 600 ~/.config/quartz-mail/env
   # Edit ~/.config/quartz-mail/env (or the unit) to set QUARTZ_MAIL_USERNAME
   # and QUARTZ_MAIL_ALLOWED_TAILNET_USERS.
   systemctl --user daemon-reload
   systemctl --user enable --now quartz-mail.service
   # Keep the user service running across reboots / SSH logouts (especially on a headless VPS):
   loginctl enable-linger "$USER"
   ```

5. **Expose behind Tailscale Serve or Caddy**
   - **Tailscale Serve (recommended — injects `Tailscale-User-Login`):**
     ```bash
     tailscale serve --bg --set-path /mail http://127.0.0.1:8505/mail
     ```
   - **Caddy (ensure SSE streaming is unbuffered with `flush_interval -1`):**
     ```caddyfile
     handle /mail* {
         reverse_proxy 127.0.0.1:8505 {
             flush_interval -1
         }
     }
     ```

## Building from Source & Development

**Prerequisites:** Node 22+ and Go 1.24+.

```bash
npm ci
```

**Build & test everything (frontend + stdlib Go server):**
```bash
npm run typecheck
npm test
npm run build
go vet ./...
go test -race ./...
make build-go
./dist/quartz-mail --version
```

`make build-go` builds the Vite client (`dist/client`), copies it into `internal/server/clientdist/` for `//go:embed`, and compiles a static `CGO_ENABLED=0` binary to `dist/quartz-mail`.

**Live dev with HMR (Go BFF + Vite `:5173`):**
```bash
QUARTZ_MAIL_USERNAME=you@your-mail-domain \
QUARTZ_MAIL_PASSWORD_FILE=~/.quartz/channels/jmap.password \
QUARTZ_MAIL_ALLOWED_TAILNET_USERS=you@your-tailnet.example \
npm run dev
```
