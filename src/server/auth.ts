import type { Context, MiddlewareHandler } from 'hono';
import type { ServerConfig } from './config.js';

/**
 * Single auth seam for upstream JMAP calls.
 * Phase 1: tailnet-auto (Basic Auth from 0600 password file).
 * Phase 3: can branch to encrypted HttpOnly session cookie here without changing proxy routes.
 */
export function getUpstreamAuthHeader(_c: Context, config: ServerConfig): string {
  const encoded = Buffer.from(`${config.jmapUsername}:${config.jmapPassword}`, 'utf8').toString('base64');
  return `Basic ${encoded}`;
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
