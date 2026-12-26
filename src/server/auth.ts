import type { Context, MiddlewareHandler } from 'hono';
import type { ServerConfig } from './config.js';

const authHeaderCache = new WeakMap<ServerConfig, { key: string; header: string }>();

/**
 * Single auth seam for upstream JMAP calls.
 * The BFF acts on upstream JMAP as the single configured mailbox account.
 * Who may use the BFF at all is gated separately by
 * `tailnetIdentityMiddleware` (Tailscale Serve identity header) when
 * `config.allowedTailnetUsers` is non-empty.
 */
export function getUpstreamAuthHeader(_c: Context, config: ServerConfig): string {
  const key = `${config.jmapUsername}:${config.jmapPassword}`;
  const cached = authHeaderCache.get(config);
  if (cached && cached.key === key) {
    return cached.header;
  }
  const encoded = Buffer.from(key, 'utf8').toString('base64');
  const header = `Basic ${encoded}`;
  authHeaderCache.set(config, { key, header });
  return header;
}

export function getTailnetUserLogin(req: Request, config: ServerConfig): string | null {
  const raw = req.headers.get(config.tailnetUserHeader);
  const login = raw?.trim().toLowerCase();
  return login ? login : null;
}

export function isAllowedTailnetUser(req: Request, config: ServerConfig): boolean {
  const allowed = config.allowedTailnetUsers ?? [];
  if (allowed.length === 0) return true;
  const login = getTailnetUserLogin(req, config);
  return login !== null && allowed.includes(login);
}

/**
 * Identity gate for BFF routes. Tailscale Serve injects
 * `Tailscale-User-Login` (the authenticated tailnet identity) and strips
 * any client-supplied copy, and the server binds 127.0.0.1 behind Serve,
 * so the header is trustworthy on that path. When no allowed users are
 * configured this is a no-op (legacy tailnet-auto: any tailnet device can
 * act as the configured mailbox) and startup warns about it.
 */
export function tailnetIdentityMiddleware(config: ServerConfig): MiddlewareHandler {
  return async (c, next) => {
    if (!isAllowedTailnetUser(c.req.raw, config)) {
      return c.json(
        {
          error:
            'Forbidden: missing or unauthorized Tailscale identity. Set --allowed-tailnet-users / QUARTZ_MAIL_ALLOWED_TAILNET_USERS to your tailnet login, and reach this service through Tailscale Serve.',
        },
        403,
      );
    }
    await next();
  };
}

export function isSameOriginRequest(req: Request): boolean {
  const secFetchSite = req.headers.get('sec-fetch-site');
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }

  const origin = req.headers.get('origin');
  if (origin) {
    const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
    if (!host) return false;
    try {
      const originUrl = new URL(origin);
      // Compare host (hostname[:port]) case-insensitively
      if (originUrl.host.toLowerCase() !== host.toLowerCase()) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * CSRF protection for mutating BFF routes under tailnet-auto auth.
 * Blocks cross-origin POSTs from untrusted sites open in the user's browser.
 */
export function csrfMiddleware(requireJsonPathSuffix = '/api/jmap/api'): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      if (!isSameOriginRequest(c.req.raw)) {
        return c.json({ error: 'Cross-origin mutating request blocked' }, 403);
      }
      if (c.req.path.endsWith(requireJsonPathSuffix)) {
        const ct = (c.req.header('content-type') ?? '').toLowerCase();
        if (!ct.startsWith('application/json')) {
          return c.json({ error: 'Content-Type must be application/json' }, 415);
        }
      }
    }
    await next();
  };
}
