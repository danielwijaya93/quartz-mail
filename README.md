# Quartz Mail

A fast, modern, Gmail-style webmail client for **Stalwart (RFC 8620 / RFC 8621 JMAP)** built with React 19, Vite, Tailwind CSS v4, and a lightweight Hono BFF proxy.

## Features
- **Gmail-style single-row thread list** with participant shorthand (`quartz`, `macmini`, `me`), message count, Subject + 1-line body snippet, attachment indicator, and hover quick actions.
- **In-place Gmail-style conversation view** (no tabs or popup windows): collapsed older message cards with 1-line snippets, expanded latest/unread messages, lazy body loading, conservative `•••` quote collapsing, and inline Reply / Reply All / Forward.
- **Sandboxed HTML rendering:** DOMPurify + no-script sandboxed `<iframe>` (`ResizeObserver` auto-sizing), `cid:` inline image resolution, remote-image blocking with opt-in toggle, and attachment preview `<dialog>`.
- **Markdown-first composer:** Sends proper `multipart/alternative` (`text/plain` + `text/html`) via RFC 8621 `drafts` → `EmailSubmission/set`, with shorthand recipient expansion and drag/drop/paste attachments.
- **Real-time SSE updates** via Stalwart's `eventSourceUrl` with automatic reconnect and `visibilitychange` resync.
- **Light & dark mode** (follows OS preference with manual override toggle), desktop notifications, unread tab badge, and Gmail keyboard shortcuts (`?` for cheat sheet).

## Install / Upgrade

Install or upgrade the standalone binary (auto-detects `linux-x64`, `linux-arm64`, `darwin-arm64`, verifies `SHA256SUMS.txt`, and restarts `quartz-mail.service` if running):

```bash
curl -fsSL https://raw.githubusercontent.com/danielwijaya93/quartz-mail/main/install.sh | sudo sh
```

<details>
<summary>Manual checksum-verified install (without piping to sh)</summary>

```bash
cd "$(mktemp -d)"
curl -fsSLO https://github.com/danielwijaya93/quartz-mail/releases/latest/download/quartz-mail-linux-x64
curl -fsSLO https://github.com/danielwijaya93/quartz-mail/releases/latest/download/SHA256SUMS.txt
grep ' quartz-mail-linux-x64$' SHA256SUMS.txt | sha256sum -c -
sudo install -m 0755 quartz-mail-linux-x64 /usr/local/bin/quartz-mail
sudo systemctl restart quartz-mail.service
```

</details>

## Development

```bash
npm install
QUARTZ_MAIL_USERNAME=you@your-mail-domain \
QUARTZ_MAIL_PASSWORD_FILE=~/.quartz/channels/jmap.password \
QUARTZ_MAIL_ALLOWED_TAILNET_USERS=you@your-tailnet.example \
npm run dev
```

The password file must be mode `0600` (the server refuses group/world-readable files). `QUARTZ_MAIL_ALLOWED_TAILNET_USERS` pins the BFF to specific Tailscale identities (the `Tailscale-User-Login` header injected by Tailscale Serve); leave it unset only if every device/user on your tailnet should be able to act as the configured mailbox.

## Build & Test

```bash
npm run typecheck
npm test
npm run build
```
