import { Hono } from 'hono';
import type { BootstrapResponse, JmapSession } from '../shared/config-types.js';
import type { ServerConfig } from './config.js';
import { getUpstreamAuthHeader } from './auth.js';

const MAX_REDIRECTS = 5;
const SAFE_ID_RE = /^[A-Za-z0-9._:@-]+$/;

const INLINE_MIME_ALLOWLIST = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
]);

interface UpstreamSessionCache {
  raw: JmapSession;
  fetchedAt: number;
}

export function isValidPathToken(token: string): boolean {
  if (!token || token.length > 256) return false;
  if (token === '.' || token === '..' || token.includes('..')) return false;
  return SAFE_ID_RE.test(token);
}

export function rewriteUpstreamToInternal(urlStr: string, internalBase: string): string {
  const internal = new URL(internalBase);
  try {
    const parsed = new URL(urlStr, internal);
    parsed.protocol = internal.protocol;
    parsed.hostname = internal.hostname;
    parsed.port = internal.port;
    return parsed.toString();
  } catch {
    return `${internalBase}${urlStr.startsWith('/') ? '' : '/'}${urlStr}`;
  }
}

/**
 * Expands RFC 6570 Level 1/3 templates used in JMAP downloadUrl / uploadUrl / eventSourceUrl.
 */
export function expandUrlTemplate(template: string, params: Record<string, string | undefined>): string {
  // Handle {?a,b,c} query expansions
  let out = template.replace(/\{\?([^}]+)\}/g, (_match, vars: string) => {
    const parts: string[] = [];
    for (const name of vars.split(',')) {
      const val = params[name.trim()];
      if (val !== undefined && val !== '') {
        parts.push(`${encodeURIComponent(name.trim())}=${encodeURIComponent(val)}`);
      }
    }
    return parts.length > 0 ? `?${parts.join('&')}` : '';
  });

  // Handle {var} simple expansions
  out = out.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const val = params[name.trim()];
    return val !== undefined ? encodeURIComponent(val) : '';
  });

  return out;
}

export function rewriteSessionForClient(session: JmapSession, basePath: string): JmapSession {
  const prefix = `${basePath}/api/jmap`;
  return {
    ...session,
    apiUrl: `${prefix}/api`,
    uploadUrl: `${prefix}/upload/{accountId}`,
    downloadUrl: `${prefix}/download/{accountId}/{blobId}/{name}?type={type}`,
    eventSourceUrl: `${prefix}/events{?types,closeafter,ping}`,
  };
}

export function getSafeContentDisposition(mimeType: string, filename: string, forceDownload: boolean): string {
  const normalizedMime = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  const safeName = filename.replace(/["\\\r\n]/g, '_').slice(0, 200) || 'attachment';
  const encoded = encodeURIComponent(safeName);
  const mode = !forceDownload && INLINE_MIME_ALLOWLIST.has(normalizedMime) ? 'inline' : 'attachment';
  return `${mode}; filename="${safeName}"; filename*=UTF-8''${encoded}`;
}

export async function fetchWithManualRedirects(
  url: string,
  init: RequestInit,
  internalBase: string,
): Promise<Response> {
  let currentUrl = rewriteUpstreamToInternal(url, internalBase);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const res = await fetch(currentUrl, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      // Drain redirect body so socket can be reused
      await res.body?.cancel();
      currentUrl = rewriteUpstreamToInternal(new URL(loc, currentUrl).toString(), internalBase);
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects from upstream JMAP server');
}

export function limitUploadStream(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): ReadableStream<Uint8Array> | null {
  if (!body) return body;
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        controller.error(new Error(`Upload exceeds max size (${maxBytes} bytes)`));
        await reader.cancel().catch(() => undefined);
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export function createJmapProxyRoutes(config: ServerConfig): Hono {
  const app = new Hono();
  let sessionCache: UpstreamSessionCache | null = null;

  async function getUpstreamSession(authHeader: string, forceRefresh = false): Promise<JmapSession> {
    const now = Date.now();
    if (!forceRefresh && sessionCache && now - sessionCache.fetchedAt < 5 * 60_000) {
      return sessionCache.raw;
    }

    const res = await fetchWithManualRedirects(
      `${config.stalwartInternalUrl}/.well-known/jmap`,
      {
        method: 'GET',
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
        },
      },
      config.stalwartInternalUrl,
    );

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`JMAP session discovery failed (${res.status}): ${body.slice(0, 200)}`);
    }

    const data = (await res.json()) as JmapSession;
    sessionCache = { raw: data, fetchedAt: now };
    return data;
  }

  // Combined bootstrap endpoint: UI config + rewritten JMAP session in one roundtrip
  app.get('/bootstrap', async (c) => {
    try {
      const authHeader = getUpstreamAuthHeader(c, config);
      const rawSession = await getUpstreamSession(authHeader);
      const payload: BootstrapResponse = {
        config: {
          accountEmail: config.jmapUsername,
          defaultDomain: config.defaultDomain,
          basePath: config.basePath,
          aliases: config.aliases,
        },
        session: rewriteSessionForClient(rawSession, config.basePath),
      };
      return c.json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Bootstrap failed';
      return c.json({ error: message }, 502);
    }
  });

  // JMAP API proxy (never auto-retries mutating calls)
  app.post('/jmap/api', async (c) => {
    try {
      const authHeader = getUpstreamAuthHeader(c, config);
      const session = await getUpstreamSession(authHeader);
      const upstreamUrl = rewriteUpstreamToInternal(session.apiUrl, config.stalwartInternalUrl);
      const rawBody = await c.req.text();

      const res = await fetch(upstreamUrl, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: rawBody,
        signal: c.req.raw.signal,
      });

      const responseText = await res.text();
      return new Response(responseText, {
        status: res.status,
        headers: {
          'Content-Type': res.headers.get('content-type') || 'application/json',
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'JMAP API request failed';
      return c.json({ error: message }, 502);
    }
  });

  // Streaming attachment upload proxy
  app.post('/jmap/upload/:accountId', async (c) => {
    const accountId = c.req.param('accountId');
    if (!isValidPathToken(accountId)) {
      return c.json({ error: 'Invalid accountId' }, 400);
    }

    try {
      const authHeader = getUpstreamAuthHeader(c, config);
      const session = await getUpstreamSession(authHeader);

      const coreCaps = session.capabilities['urn:ietf:params:jmap:core'] as { maxSizeUpload?: number } | undefined;
      const maxSizeUpload = coreCaps?.maxSizeUpload ?? 50 * 1024 * 1024;
      const contentLength = Number.parseInt(c.req.header('content-length') ?? '0', 10);
      if (contentLength > maxSizeUpload) {
        return c.json({ error: `Attachment exceeds max upload size (${maxSizeUpload} bytes)` }, 413);
      }

      const expanded = expandUrlTemplate(session.uploadUrl, { accountId });
      const upstreamUrl = rewriteUpstreamToInternal(expanded, config.stalwartInternalUrl);

      // Enforce the size cap on the actual stream, not just the optional
      // Content-Length header (chunked uploads may omit it entirely).
      const limitedBody = limitUploadStream(c.req.raw.body, maxSizeUpload);

      const res = await fetch(upstreamUrl, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': c.req.header('content-type') || 'application/octet-stream',
          ...(contentLength > 0 ? { 'Content-Length': String(contentLength) } : {}),
        },
        body: limitedBody,
        // @ts-expect-error Node 22+ fetch streaming request body
        duplex: 'half',
        signal: c.req.raw.signal,
      });

      const text = await res.text();
      return new Response(text, {
        status: res.status,
        headers: {
          'Content-Type': res.headers.get('content-type') || 'application/json',
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Upload failed';
      return c.json({ error: message }, 502);
    }
  });

  // Streaming attachment download proxy with strict XSS & path-traversal hardening
  app.get('/jmap/download/:accountId/:blobId/:name', async (c) => {
    const accountId = c.req.param('accountId');
    const blobId = c.req.param('blobId');
    const name = c.req.param('name');
    if (!isValidPathToken(accountId) || !isValidPathToken(blobId)) {
      return c.json({ error: 'Invalid download parameters' }, 400);
    }

    try {
      const authHeader = getUpstreamAuthHeader(c, config);
      const session = await getUpstreamSession(authHeader);
      const requestedType = c.req.query('type') || 'application/octet-stream';
      const forceDownload = c.req.query('download') === '1';

      const expanded = expandUrlTemplate(session.downloadUrl, {
        accountId,
        blobId,
        name,
        type: requestedType,
      });
      const upstreamUrl = rewriteUpstreamToInternal(expanded, config.stalwartInternalUrl);

      const res = await fetchWithManualRedirects(
        upstreamUrl,
        {
          method: 'GET',
          headers: { Authorization: authHeader },
          signal: c.req.raw.signal,
        },
        config.stalwartInternalUrl,
      );

      if (!res.ok) {
        return c.json({ error: `Download failed (${res.status})` }, res.status as 404);
      }

      const contentType = res.headers.get('content-type') || requestedType;
      const headers = new Headers({
        'Content-Type': contentType,
        'Content-Disposition': getSafeContentDisposition(contentType, name, forceDownload),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Cache-Control': 'private, max-age=300',
      });
      const cl = res.headers.get('content-length');
      if (cl) headers.set('Content-Length', cl);

      return new Response(res.body, { status: 200, headers });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Download failed';
      return c.json({ error: message }, 502);
    }
  });

  // Streaming SSE proxy (aborts upstream cleanly when browser disconnects)
  app.get('/jmap/events', async (c) => {
    const authHeader = getUpstreamAuthHeader(c, config);
    const abortController = new AbortController();

    const onClientAbort = () => abortController.abort();
    c.req.raw.signal.addEventListener('abort', onClientAbort, { once: true });

    try {
      const session = await getUpstreamSession(authHeader);
      const types = c.req.query('types') || 'Email,Mailbox,Thread';
      const closeafter = c.req.query('closeafter') || 'no';
      const ping = c.req.query('ping') || '30';

      const expanded = expandUrlTemplate(session.eventSourceUrl, { types, closeafter, ping });
      const upstreamUrl = rewriteUpstreamToInternal(expanded, config.stalwartInternalUrl);

      const res = await fetch(upstreamUrl, {
        method: 'GET',
        headers: {
          Authorization: authHeader,
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
        signal: abortController.signal,
      });

      if (!res.ok || !res.body) {
        c.req.raw.signal.removeEventListener('abort', onClientAbort);
        return c.json({ error: `SSE upstream error (${res.status})` }, 502);
      }

      const reader = res.body.getReader();
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          // Flush an immediate SSE comment so EventSource.onopen fires right away instead of waiting for ping=30
          controller.enqueue(encoder.encode(': connected\n\n'));
        },
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch {
            controller.close();
          }
        },
        cancel() {
          abortController.abort();
          reader.cancel().catch(() => {});
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    } catch (err) {
      c.req.raw.signal.removeEventListener('abort', onClientAbort);
      if (abortController.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      const message = err instanceof Error ? err.message : 'SSE connection failed';
      return c.json({ error: message }, 502);
    }
  });

  return app;
}
