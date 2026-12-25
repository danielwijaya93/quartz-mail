import { describe, expect, it } from 'vitest';
import { isSameOriginRequest } from '../src/server/auth.js';
import {
  expandUrlTemplate,
  getSafeContentDisposition,
  isValidPathToken,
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
      rewriteUpstreamToInternal('https://dw-yoga.tail67cef1.ts.net/jmap/api', 'http://127.0.0.1:8080'),
    ).toBe('http://127.0.0.1:8080/jmap/api');

    expect(rewriteUpstreamToInternal('/jmap/session', 'http://127.0.0.1:8080')).toBe(
      'http://127.0.0.1:8080/jmap/session',
    );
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
      username: 'daniel@q.network',
      apiUrl: 'https://dw-yoga.tail67cef1.ts.net/jmap/api',
      uploadUrl: 'https://dw-yoga.tail67cef1.ts.net/jmap/upload/{accountId}/',
      downloadUrl: 'https://dw-yoga.tail67cef1.ts.net/jmap/download/{accountId}/{blobId}/{name}',
      eventSourceUrl: 'https://dw-yoga.tail67cef1.ts.net/jmap/events{?types,closeafter,ping}',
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
    const evil = new Request('https://dw-yoga.tail67cef1.ts.net/mail/api/jmap/api', {
      method: 'POST',
      headers: {
        Host: 'dw-yoga.tail67cef1.ts.net',
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    expect(isSameOriginRequest(evil)).toBe(false);

    const good = new Request('https://dw-yoga.tail67cef1.ts.net/mail/api/jmap/api', {
      method: 'POST',
      headers: {
        Host: 'dw-yoga.tail67cef1.ts.net',
        Origin: 'https://dw-yoga.tail67cef1.ts.net',
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    expect(isSameOriginRequest(good)).toBe(true);
  });
});
