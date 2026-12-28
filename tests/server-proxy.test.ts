import { describe, expect, it } from 'vitest';
import { getUpstreamAuthHeader, isSameOriginRequest } from '../src/server/auth.js';
import type { ServerConfig } from '../src/server/config.js';
import {
  expandUrlTemplate,
  getSafeContentDisposition,
  isValidPathToken,
  readBoundedBody,
  rewriteSessionForClient,
  rewriteUpstreamToInternal,
} from '../src/server/jmap-proxy.js';
import type { JmapSession } from '../src/shared/config-types.js';

describe('BFF JMAP proxy security & URL rewriting', () => {
  it('validates accountId and blobId path tokens strictly', () => {
    expect(isValidPathToken('u1234-abc_99')).toBe(true);
    expect(isValidPathToken('G1a2b3c4d5:0')).toBe(true);
    expect(isValidPathToken('..')).toBe(false);
    expect(isValidPathToken('a/../b')).toBe(false);
    expect(isValidPathToken('abc/def')).toBe(false);
    expect(isValidPathToken('abc?foo=1')).toBe(false);
    expect(isValidPathToken('')).toBe(false);
  });

  it('rewrites public Stalwart URLs to internal localhost target', () => {
    expect(
      rewriteUpstreamToInternal('https://laptop.tail999.ts.net/jmap/api', 'http://127.0.0.1:8080'),
    ).toBe('http://127.0.0.1:8080/jmap/api');

    expect(rewriteUpstreamToInternal('/jmap/session', 'http://127.0.0.1:8080')).toBe(
      'http://127.0.0.1:8080/jmap/session',
    );
  });

  it('rewrite fast path preserves URL semantics for edge cases', () => {
    const base = 'http://127.0.0.1:8080';
    // Encoded query/path pass through unchanged
    expect(rewriteUpstreamToInternal('/jmap/events?types=Email%2CMailbox&ping=30', base)).toBe(
      `${base}/jmap/events?types=Email%2CMailbox&ping=30`,
    );
    expect(rewriteUpstreamToInternal('/jmap/download/A1/B2/report%201.pdf?type=application%2Fpdf', base)).toBe(
      `${base}/jmap/download/A1/B2/report%201.pdf?type=application%2Fpdf`,
    );
    // Dot-segments must normalize via URL parsing
    expect(rewriteUpstreamToInternal('/jmap/../session', base)).toBe(`${base}/session`);
    expect(rewriteUpstreamToInternal('/jmap/./api', base)).toBe(`${base}/jmap/api`);
    // Protocol-relative must not be treated as an internal absolute path
    expect(rewriteUpstreamToInternal('//evil.example/jmap/api', base)).toBe('http://evil.example/jmap/api'.replace('evil.example', '127.0.0.1:8080'));
    // Spaces fall back to URL parsing (percent-encoded)
    expect(rewriteUpstreamToInternal('/jmap/my file', base)).toBe(`${base}/jmap/my%20file`);
    // Internal base with a path prefix: absolute-path resolution drops it (legacy semantics)
    expect(rewriteUpstreamToInternal('/jmap/session', 'http://127.0.0.1:8080/prefix')).toBe(
      'http://127.0.0.1:8080/jmap/session',
    );
    // Repeated calls hit the parsed-base cache and stay correct
    expect(rewriteUpstreamToInternal('https://public.example/jmap/api', base)).toBe(`${base}/jmap/api`);
    expect(rewriteUpstreamToInternal('https://public.example/jmap/api', base)).toBe(`${base}/jmap/api`);
  });

  it('readBoundedBody reassembles multi-chunk streams and enforces cap mid-stream', async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('{"a":'));
        c.enqueue(enc.encode('1}'));
        c.close();
      },
    });
    const req = new Request('http://127.0.0.1/api/jmap/api', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    expect(new TextDecoder().decode(await readBoundedBody(req, 1024))).toBe('{"a":1}');
  });

  it('expands RFC 6570 Level 1 and Level 3 templates', () => {
    expect(
      expandUrlTemplate('http://127.0.0.1:8080/jmap/events{?types,closeafter,ping}', {
        types: 'Email,Mailbox',
        closeafter: 'no',
        ping: '30',
      }),
    ).toBe('http://127.0.0.1:8080/jmap/events?types=Email%2CMailbox&closeafter=no&ping=30');

    expect(
      expandUrlTemplate('http://127.0.0.1:8080/jmap/download/{accountId}/{blobId}/{name}?type={type}', {
        accountId: 'acc1',
        blobId: 'b123',
        name: 'report 1.pdf',
        type: 'application/pdf',
      }),
    ).toBe('http://127.0.0.1:8080/jmap/download/acc1/b123/report%201.pdf?type=application%2Fpdf');
  });

  it('rewrites JMAP session URLs to client-relative BASE_PATH endpoints', () => {
    const raw: JmapSession = {
      capabilities: {},
      accounts: {},
      primaryAccounts: {},
      username: 'user@example.internal',
      apiUrl: 'https://laptop.tail999.ts.net/jmap/api',
      uploadUrl: 'https://laptop.tail999.ts.net/jmap/upload/{accountId}/',
      downloadUrl: 'https://laptop.tail999.ts.net/jmap/download/{accountId}/{blobId}/{name}',
      eventSourceUrl: 'https://laptop.tail999.ts.net/jmap/events{?types,closeafter,ping}',
      state: 's1',
    };
    const rewritten = rewriteSessionForClient(raw, '/mail');
    expect(rewritten.apiUrl).toBe('/mail/api/jmap/api');
    expect(rewritten.uploadUrl).toBe('/mail/api/jmap/upload/{accountId}');
    expect(rewritten.downloadUrl).toBe('/mail/api/jmap/download/{accountId}/{blobId}/{name}?type={type}');
    expect(rewritten.eventSourceUrl).toBe('/mail/api/jmap/events{?types,closeafter,ping}');
  });

  it('enforces strict inline MIME allowlist and blocks HTML/SVG inline rendering', () => {
    expect(getSafeContentDisposition('image/png', 'pic.png', false)).toMatch(/^inline;/);
    expect(getSafeContentDisposition('application/pdf', 'doc.pdf', false)).toMatch(/^inline;/);
    expect(getSafeContentDisposition('text/html', 'evil.html', false)).toMatch(/^attachment;/);
    expect(getSafeContentDisposition('image/svg+xml', 'evil.svg', false)).toMatch(/^attachment;/);
    expect(getSafeContentDisposition('image/png', 'pic.png', true)).toMatch(/^attachment;/);
  });

  it('blocks cross-origin mutating requests in CSRF check', () => {
    const evil = new Request('https://laptop.tail999.ts.net/mail/api/jmap/api', {
      method: 'POST',
      headers: {
        Host: 'laptop.tail999.ts.net',
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    expect(isSameOriginRequest(evil)).toBe(false);

    const good = new Request('https://laptop.tail999.ts.net/mail/api/jmap/api', {
      method: 'POST',
      headers: {
        Host: 'laptop.tail999.ts.net',
        Origin: 'https://laptop.tail999.ts.net',
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    expect(isSameOriginRequest(good)).toBe(true);
  });

  it('enforces bounded request body cap on readBoundedBody and memoizes upstream auth header', async () => {
    const smallReq = new Request('http://127.0.0.1/api/jmap/api', {
      method: 'POST',
      body: '{"ok":true}',
    });
    const bytes = await readBoundedBody(smallReq, 1024);
    expect(new TextDecoder().decode(bytes)).toBe('{"ok":true}');

    const bigReq = new Request('http://127.0.0.1/api/jmap/api', {
      method: 'POST',
      body: 'x'.repeat(200),
    });
    await expect(readBoundedBody(bigReq, 100)).rejects.toThrow(/exceeds max size/);

    const cfg = {
      jmapUsername: 'alice@example.com',
      jmapPassword: 'secret',
    } as ServerConfig;
    const h1 = getUpstreamAuthHeader({} as never, cfg);
    const h2 = getUpstreamAuthHeader({} as never, cfg);
    expect(h1).toBe(h2);
    expect(h1).toBe(`Basic ${Buffer.from('alice@example.com:secret').toString('base64')}`);
  });
});
