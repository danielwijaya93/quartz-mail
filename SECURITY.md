# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Quartz Mail, please do **not** open a public GitHub issue.

Instead, report it privately via [GitHub Security Advisories](https://github.com/danielwijaya93/quartz-mail/security/advisories/new) or by email to the repository owner. Include:

- A description of the vulnerability and its potential impact
- Steps to reproduce or a minimal proof of concept
- Any suggested remediation if known

We will acknowledge receipt promptly and coordinate a fix before public disclosure.

## Security Model & Best Practices

- **Single-mailbox BFF:** quartz-mail proxies to one configured JMAP mailbox using a password read from a `0600` file (enforced at startup). Anyone who can use the BFF can read and send as that mailbox, so restrict who can reach it.
- **Tailnet identity gate:** when `QUARTZ_MAIL_ALLOWED_TAILNET_USERS` / `--allowed-tailnet-users` is configured, BFF routes require the `Tailscale-User-Login` header injected by Tailscale Serve to match an allowed login. If it is unset, any tailnet device/user can act as the mailbox — restrict Tailscale Serve ACLs accordingly, or set the allowlist.
- **Loopback bind:** the server binds `127.0.0.1` by default and is meant to be exposed only via Tailscale Serve (or an equivalent authenticated private proxy). Do not bind it directly to a public interface.
- **CSRF:** mutating BFF routes enforce same-origin `Origin`/`Sec-Fetch-Site` checks and `Content-Type: application/json` on the JMAP API route.
- **Email rendering:** HTML mail is sanitized with DOMPurify and rendered in an opaque-origin sandboxed iframe (no `allow-same-origin`, no `allow-scripts` for email content; only a hash-pinned height reporter runs). Attachments are served with `nosniff`, a sandbox CSP, and an inline MIME allowlist that excludes HTML/SVG.
- **Updates:** install release binaries only after verifying them against the release `SHA256SUMS.txt`.
