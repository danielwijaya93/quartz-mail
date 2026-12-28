import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCidMap,
  HEIGHT_REPORTER_SCRIPT,
  HEIGHT_REPORTER_SCRIPT_SHA256,
} from '../src/client/utils/sanitize.js';
import { isAttachmentPreviewable, isTextCodePreviewable } from '../src/shared/mime.js';
import { isAllowedTailnetUser } from '../src/server/auth.js';
import { loadServerConfig, parseAliases, parseAllowedTailnetUsers, type ServerConfig } from '../src/server/config.js';
import { createApp } from '../src/server/index.js';
import { limitUploadStream } from '../src/server/jmap-proxy.js';

function testConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    port: 8505,
    host: '127.0.0.1',
    basePath: '/mail',
    stalwartInternalUrl: 'http://127.0.0.1:9',
    jmapUsername: 'user@example.com',
    jmapPassword: 'test-password',
    allowedTailnetUsers: ['owner@example.com'],
    tailnetUserHeader: 'tailscale-user-login',
    defaultDomain: 'example.com',
    aliases: [],
    clientDistDir: '/nonexistent-client-dist',
    ...overrides,
  };
}

describe('default aliases', () => {
  it('defaults to only quartz and me without inventing unprovisioned remote nodes', () => {
    const aliases = parseAliases(undefined, 'user@example.internal', 'example.internal');
    expect(aliases.map((a) => a.shorthand)).toEqual(['quartz', 'me']);
  });

  it('parses comma-separated aliases and applies known labels/colors', () => {
    const aliases = parseAliases(
      'quartz:quartz@example.internal,agy:agy@example.internal,me:user@example.internal',
      'user@example.internal',
      'example.internal',
    );
    expect(aliases).toEqual([
      { shorthand: 'quartz', email: 'quartz@example.internal', label: 'Quartz', color: '#6366f1' },
      { shorthand: 'agy', email: 'agy@example.internal', label: 'Agy', color: '#f59e0b' },
      { shorthand: 'me', email: 'user@example.internal', label: 'me', color: '#10b981' },
    ]);
  });
});

describe('tailnet identity gate', () => {
  it('parses and normalises the allowed-users list', () => {
    expect(parseAllowedTailnetUsers(undefined)).toEqual([]);
    expect(parseAllowedTailnetUsers('  ')).toEqual([]);
    expect(parseAllowedTailnetUsers('Owner@Example.COM, other@example.com,,owner@example.com')).toEqual([
      'owner@example.com',
      'other@example.com',
    ]);
  });

  it('allows only configured Tailscale logins when configured', () => {
    const cfg = testConfig();
    const mk = (login?: string) =>
      new Request('http://127.0.0.1:8505/mail/api/bootstrap', {
        headers: login ? { 'Tailscale-User-Login': login } : {},
      });
    expect(isAllowedTailnetUser(mk('owner@example.com'), cfg)).toBe(true);
    expect(isAllowedTailnetUser(mk('OWNER@EXAMPLE.COM'), cfg)).toBe(true);
    expect(isAllowedTailnetUser(mk('someone-else@example.com'), cfg)).toBe(false);
    expect(isAllowedTailnetUser(mk(), cfg)).toBe(false);
  });

  it('is a no-op when no allowed users are configured (legacy tailnet-auto)', () => {
    const cfg = testConfig({ allowedTailnetUsers: [] });
    expect(isAllowedTailnetUser(new Request('http://127.0.0.1/mail/api/bootstrap'), cfg)).toBe(true);
  });

  it('returns 403 from the BFF without an authorized identity, and sets security headers', async () => {
    const app = createApp(testConfig());
    const blocked = await app.request('http://127.0.0.1:8505/mail/api/bootstrap');
    expect(blocked.status).toBe(403);

    const wrongUser = await app.request('http://127.0.0.1:8505/mail/api/bootstrap', {
      headers: { 'Tailscale-User-Login': 'intruder@example.com' },
    });
    expect(wrongUser.status).toBe(403);

    const health = await app.request('http://127.0.0.1:8505/mail/healthz');
    expect(health.status).toBe(200);
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('x-frame-options')).toBe('DENY');
    expect(health.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});

describe('password file permissions', () => {
  const envKeys = [
    'QUARTZ_MAIL_PASSWORD',
    'QUARTZ_MAIL_PASSWORD_FILE',
    'QUARTZ_MAIL_USERNAME',
    'QUARTZ_MAIL_ALLOWED_TAILNET_USERS',
    'PORT',
    'HOST',
  ] as const;
  let saved: Record<string, string | undefined> = {};
  let dir: string | undefined;

  afterEach(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    saved = {};
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('rejects a group/world-readable password file and accepts 0600', () => {
    saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    dir = mkdtempSync(join(tmpdir(), 'qm-pw-'));
    const pwFile = join(dir, 'jmap.password');
    writeFileSync(pwFile, 'test-password\n');
    chmodSync(pwFile, 0o644);
    process.env.QUARTZ_MAIL_PASSWORD_FILE = pwFile;
    process.env.QUARTZ_MAIL_USERNAME = 'user@example.com';
    delete process.env.QUARTZ_MAIL_PASSWORD;
    delete process.env.QUARTZ_MAIL_ALLOWED_TAILNET_USERS;
    expect(() => loadServerConfig([])).toThrow(/loose permissions/);

    chmodSync(pwFile, 0o600);
    const cfg = loadServerConfig([]);
    expect(cfg.jmapPassword).toBe('test-password');
    expect(cfg.jmapUsername).toBe('user@example.com');
  });
});

describe('upload stream limit', () => {
  it('errors once the streamed byte count exceeds the cap (no Content-Length needed)', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5, 6, 7]));
        controller.close();
      },
    });
    const limited = limitUploadStream(body, 5);
    const reader = limited!.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    await expect(reader.read()).rejects.toThrow(/exceeds max size/);
  });

  it('passes through bodies within the cap untouched', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      },
    });
    const limited = limitUploadStream(body, 10);
    const chunks: number[] = [];
    const reader = limited!.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(...value);
    }
    expect(chunks).toEqual([1, 2, 3]);
  });
});

describe('HTML email iframe isolation & height reporter', () => {
  it('matches HEIGHT_REPORTER_SCRIPT_SHA256 exactly', () => {
    const computed = createHash('sha256').update(HEIGHT_REPORTER_SCRIPT).digest('base64');
    expect(computed).toBe(HEIGHT_REPORTER_SCRIPT_SHA256);
    expect(HEIGHT_REPORTER_SCRIPT).toContain('__qm_root');
  });

  it('resolves cid: inline image URLs to absolute URLs when an app origin is provided', () => {
    const map = buildCidMap(
      [{ blobId: 'b1', cid: '<img-1@example.com>', name: 'chart.png', type: 'image/png', size: 123 }],
      (blobId, name, type) => `/mail/api/jmap/download/acc/${blobId}/${name}?type=${encodeURIComponent(type)}`,
      'https://mail.tailnet.ts.net',
    );
    expect(map.get('img-1@example.com')).toBe(
      'https://mail.tailnet.ts.net/mail/api/jmap/download/acc/b1/chart.png?type=image%2Fpng',
    );
  });

  it('allows safe text/code previews while strictly blocking HTML and SVG', () => {
    expect(isTextCodePreviewable('application/octet-stream', 'notes.md')).toBe(true);
    expect(isTextCodePreviewable('application/json', 'data.json')).toBe(true);
    expect(isTextCodePreviewable('application/octet-stream', 'patch.diff')).toBe(true);
    expect(isTextCodePreviewable('application/octet-stream', 'script.py')).toBe(true);

    // NEVER preview HTML or SVG inline or as text/iframe
    expect(isTextCodePreviewable('text/html', 'evil.html')).toBe(false);
    expect(isAttachmentPreviewable('text/html', 'evil.html')).toBe(false);
    expect(isTextCodePreviewable('text/plain', 'disguised.html')).toBe(false);
    expect(isTextCodePreviewable('image/svg+xml', 'evil.svg')).toBe(false);
    expect(isAttachmentPreviewable('image/svg+xml', 'evil.svg')).toBe(false);
    expect(isTextCodePreviewable('text/plain', 'disguised.svg')).toBe(false);
  });
});
