import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildCidMap,
  HEIGHT_REPORTER_SCRIPT,
  HEIGHT_REPORTER_SCRIPT_SHA256,
} from '../src/client/utils/sanitize.js';
import { isAttachmentPreviewable, isTextCodePreviewable } from '../src/shared/mime.js';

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
