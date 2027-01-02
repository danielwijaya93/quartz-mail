// @vitest-environment happy-dom
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

// happy-dom v21 has two DOM spec divergences that break DOMPurify's prototype-cached
// anti-clobbering helpers:
// 1. Node.prototype.nodeName returns "" for Element/Text/Comment (overridden on subclasses).
// 2. Document.createNodeIterator loses iteration position when the current node is removed.
// Patch both on the test environment's happy-dom prototypes before loading DOMPurify.
function patchHappyDomForDomPurify(): void {
  const elNodeNameGet = Object.getOwnPropertyDescriptor(Element.prototype, 'nodeName')?.get;
  const nodeNodeNameGet = Object.getOwnPropertyDescriptor(Node.prototype, 'nodeName')?.get;
  if (elNodeNameGet && nodeNodeNameGet) {
    Object.defineProperty(Node.prototype, 'nodeName', {
      configurable: true,
      get(this: Node) {
        if (this instanceof Element) return elNodeNameGet.call(this);
        if (this.nodeType === 3) return '#text';
        if (this.nodeType === 8) return '#comment';
        if (this.nodeType === 9) return '#document';
        if (this.nodeType === 11) return '#document-fragment';
        return nodeNodeNameGet.call(this);
      },
    });
  }

  let docProto: object | null = Object.getPrototypeOf(document);
  while (docProto && !Object.hasOwn(docProto, 'createNodeIterator')) {
    docProto = Object.getPrototypeOf(docProto);
  }
  if (docProto) {
    (docProto as Document).createNodeIterator = function createNodeIterator(
      root: Node,
      whatToShow = 0xffffffff,
    ): NodeIterator {
      let ref: Node = root;
      let beforeRef = true;
      let prevParent: Node | null = null;
      let prevSib: Node | null = null;

      const isDescendantOrSelf = (node: Node, ancestor: Node): boolean => {
        for (let cur: Node | null = node; cur; cur = cur.parentNode) {
          if (cur === ancestor) return true;
        }
        return false;
      };
      const nextInTree = (node: Node): Node | null => {
        if (node.firstChild) return node.firstChild;
        for (let cur: Node | null = node; cur && cur !== root; cur = cur.parentNode) {
          if (cur.nextSibling) return cur.nextSibling;
        }
        return null;
      };
      const accept = (n: Node): boolean => ((1 << (n.nodeType - 1)) & whatToShow) !== 0;

      return {
        nextNode(): Node | null {
          let node: Node | null;
          if (beforeRef) {
            beforeRef = false;
            node = ref;
          } else if (isDescendantOrSelf(ref, root)) {
            node = nextInTree(ref);
          } else {
            node = prevSib ? prevSib.nextSibling : (prevParent?.firstChild ?? null);
            if (!node && prevParent) {
              for (let cur: Node | null = prevParent; cur && cur !== root; cur = cur.parentNode) {
                if (cur.nextSibling) {
                  node = cur.nextSibling;
                  break;
                }
              }
            }
          }
          while (node) {
            if (accept(node)) {
              ref = node;
              prevParent = node.parentNode;
              prevSib = node.previousSibling;
              return node;
            }
            node = nextInTree(node);
          }
          return null;
        },
      } as NodeIterator;
    };
  }
}

patchHappyDomForDomPurify();

const { HEIGHT_REPORTER_SCRIPT, HEIGHT_REPORTER_SCRIPT_SHA256, prepareEmailIframeDoc } = await import(
  '../src/client/utils/sanitize.js'
);

function extractRootHtml(srcDoc: string): string {
  const match = srcDoc.match(/<div id="__qm_root">([\s\S]*?)<\/div><script>/);
  if (!match || match[1] === undefined) throw new Error('Could not extract #__qm_root from srcDoc');
  return match[1];
}

describe('prepareEmailIframeDoc (HTML sanitization & iframe isolation)', () => {
  it('strips XSS payloads including scripts, event handlers, javascript: URLs, iframes, and SVG onload', () => {
    const hostile = [
      '<script>alert("xss-script")</script>',
      '<img src="x" onerror="alert(1)" onload="alert(2)">',
      '<div onclick="alert(3)" onmouseover="alert(4)">safe text</div>',
      '<a href="javascript:alert(5)">evil link</a>',
      '<img src="javascript:alert(6)">',
      '<iframe srcdoc="<script>alert(7)</script>"></iframe>',
      '<svg onload="alert(8)"><script>alert(9)</script></svg>',
      '<form action="https://evil.example"><input type="text"><button>Send</button></form>',
    ].join('\n');

    const { srcDoc } = prepareEmailIframeDoc(hostile, {
      allowRemoteImages: false,
      cidMap: new Map(),
      appOrigin: 'https://mail.tailnet.ts.net',
    });

    const rootHtml = extractRootHtml(srcDoc);
    expect(rootHtml).toContain('safe text');
    expect(rootHtml).not.toMatch(/<script\b/i);
    expect(rootHtml).not.toMatch(/\bon(?:error|load|click|mouseover)\s*=/i);
    expect(rootHtml).not.toMatch(/javascript:/i);
    expect(rootHtml).not.toMatch(/<iframe\b/i);
    expect(rootHtml).not.toMatch(/srcdoc=/i);
    expect(rootHtml).not.toMatch(/<form\b|<input\b|<button\b/i);

    // Ensure the only <script> tag in the entire document is our pinned height reporter
    const scriptMatches = [...srcDoc.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scriptMatches).toHaveLength(1);
    expect(scriptMatches[0]?.[1]).toBe(HEIGHT_REPORTER_SCRIPT);
  });

  it('rewrites cid: inline images (case-insensitive & angle-bracket tolerant) and tracks usedInlineCids', () => {
    const cidMap = new Map<string, string>([
      ['logo@example.com', 'https://mail.tailnet.ts.net/mail/api/jmap/download/acc/b1/logo.png?type=image%2Fpng'],
      ['chart@example.com', 'https://mail.tailnet.ts.net/mail/api/jmap/download/acc/b2/chart.png?type=image%2Fpng'],
    ]);

    const html = [
      '<img src="cid:logo@example.com" alt="logo">',
      '<img src="CID:<CHART@EXAMPLE.COM>" alt="chart">',
      '<img src="cid:missing@example.com" alt="missing">',
    ].join('');

    const { srcDoc, usedInlineCids, hasBlockedRemoteImages } = prepareEmailIframeDoc(html, {
      allowRemoteImages: false,
      cidMap,
      appOrigin: 'https://mail.tailnet.ts.net',
    });

    const rootHtml = extractRootHtml(srcDoc);
    expect(rootHtml).toContain(
      'src="https://mail.tailnet.ts.net/mail/api/jmap/download/acc/b1/logo.png?type=image%2Fpng"',
    );
    expect(rootHtml).toContain(
      'src="https://mail.tailnet.ts.net/mail/api/jmap/download/acc/b2/chart.png?type=image%2Fpng"',
    );
    expect(rootHtml).toContain('src="" alt="missing"');
    expect(usedInlineCids.has('logo@example.com')).toBe(true);
    expect(usedInlineCids.has('chart@example.com')).toBe(true);
    expect(usedInlineCids.has('missing@example.com')).toBe(false);
    expect(hasBlockedRemoteImages).toBe(false);
  });

  it('blocks remote images and strips CSS url() when allowRemoteImages is false', () => {
    const html = [
      '<img src="https://tracker.example/pixel.gif" alt="pixel">',
      '<div style="background-image: url(\'https://tracker.example/bg.png\')">banner</div>',
      '<style>.hero { background: url(http://tracker.example/hero.jpg); }</style>',
    ].join('');

    const { srcDoc, hasBlockedRemoteImages } = prepareEmailIframeDoc(html, {
      allowRemoteImages: false,
      cidMap: new Map(),
      appOrigin: 'https://mail.tailnet.ts.net',
    });

    const rootHtml = extractRootHtml(srcDoc);
    expect(hasBlockedRemoteImages).toBe(true);
    expect(rootHtml).toContain('src="data:image/gif;base64,');
    expect(rootHtml).toContain('data-blocked-src="https://tracker.example/pixel.gif"');
    expect(rootHtml).not.toMatch(/url\(\s*['"]?\s*https?:\/\//i);

    // CSP img-src must NOT permit remote http:/https: origins
    const cspMatch = srcDoc.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    expect(cspMatch).not.toBeNull();
    expect(cspMatch?.[1]).toContain('img-src https://mail.tailnet.ts.net data: blob:;');
    expect(cspMatch?.[1]).not.toContain('https: http:');
  });

  it('allows remote images and CSS url() when allowRemoteImages is true', () => {
    const html = [
      '<img src="https://cdn.example/photo.png" alt="photo">',
      '<style>.hero { background: url(https://cdn.example/hero.jpg); }</style>',
    ].join('');

    const { srcDoc, hasBlockedRemoteImages } = prepareEmailIframeDoc(html, {
      allowRemoteImages: true,
      cidMap: new Map(),
      appOrigin: 'https://mail.tailnet.ts.net',
    });

    const rootHtml = extractRootHtml(srcDoc);
    expect(hasBlockedRemoteImages).toBe(false);
    expect(rootHtml).toContain('src="https://cdn.example/photo.png"');
    expect(rootHtml).toContain('url(https://cdn.example/hero.jpg)');

    const cspMatch = srcDoc.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    expect(cspMatch?.[1]).toContain('img-src https://mail.tailnet.ts.net data: blob: https: http:;');
  });

  it('rewrites all links to target="_blank" and rel="noopener noreferrer"', () => {
    const html = [
      '<a href="https://example.com/a">plain</a>',
      '<a href="https://example.com/b" target="_self" rel="opener">override</a>',
    ].join('');

    const { srcDoc } = prepareEmailIframeDoc(html, {
      allowRemoteImages: false,
      cidMap: new Map(),
    });

    const rootHtml = extractRootHtml(srcDoc);
    expect(rootHtml).not.toContain('target="_self"');
    expect(rootHtml).not.toContain('rel="opener"');
    const links = rootHtml.match(/<a\b[^>]*>/g) ?? [];
    expect(links).toHaveLength(2);
    for (const tag of links) {
      expect(tag).toContain('target="_blank"');
      expect(tag).toContain('rel="noopener noreferrer"');
    }
  });

  it('emits a strict CSP meta tag whose script-src SHA-256 hash matches HEIGHT_REPORTER_SCRIPT', () => {
    const { srcDoc } = prepareEmailIframeDoc('<p>Hello world</p>', {
      allowRemoteImages: false,
      cidMap: new Map(),
      isDarkSurface: true,
      appOrigin: 'https://mail.tailnet.ts.net',
    });

    const cspMatch = srcDoc.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch?.[1] ?? '';

    const scriptMatch = srcDoc.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const embeddedScript = scriptMatch?.[1] ?? '';

    const actualHash = createHash('sha256').update(embeddedScript).digest('base64');
    expect(actualHash).toBe(HEIGHT_REPORTER_SCRIPT_SHA256);
    expect(csp).toContain(`script-src 'sha256-${actualHash}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain('font-src data:');
    // Dark surface styling applied
    expect(srcDoc).toContain('#16181d');
  });

  it('blocks remote CSS url() reliably across consecutive calls (no /gi lastIndex leak)', () => {
    const html = [
      '<div style="background-image: url(\'https://tracker.example/bg.png\')">banner</div>',
      '<style>.hero { background: url(https://tracker.example/hero.jpg); }</style>',
    ].join('');

    for (let i = 0; i < 2; i++) {
      const { srcDoc, hasBlockedRemoteImages } = prepareEmailIframeDoc(html, {
        allowRemoteImages: false,
        cidMap: new Map(),
        appOrigin: 'https://mail.tailnet.ts.net',
      });
      const rootHtml = extractRootHtml(srcDoc);
      expect(hasBlockedRemoteImages).toBe(true);
      expect(rootHtml).not.toMatch(/url\(\s*['"]?\s*https?:\/\//i);
    }
  });

  it('blocks remote img and source srcset attributes when allowRemoteImages is false', () => {
    const html = [
      '<img src="https://tracker.example/1x.png" srcset="https://tracker.example/2x.png 2x" alt="both">',
      '<img srcset="https://tracker.example/only-2x.png 2x" alt="srcset-only">',
      '<picture><source srcset="https://tracker.example/hero.webp 1x, https://tracker.example/hero@2x.webp 2x"></picture>',
    ].join('');

    const { srcDoc, hasBlockedRemoteImages } = prepareEmailIframeDoc(html, {
      allowRemoteImages: false,
      cidMap: new Map(),
      appOrigin: 'https://mail.tailnet.ts.net',
    });

    const rootHtml = extractRootHtml(srcDoc);
    expect(hasBlockedRemoteImages).toBe(true);
    expect(rootHtml).not.toMatch(/\bsrcset\s*=/i);
    expect(rootHtml).toContain('data-blocked-src="https://tracker.example/1x.png"');
    expect(rootHtml).toContain('data-blocked-src="https://tracker.example/only-2x.png"');
    expect(rootHtml).toContain('data-blocked-src="https://tracker.example/hero.webp"');
    expect(rootHtml.match(/src="data:image\/gif;base64,/g)).toHaveLength(3);
  });

  it('does not add target or rel to anchor tags without href', () => {
    const { srcDoc } = prepareEmailIframeDoc('<a name="top">top</a>', {
      allowRemoteImages: false,
      cidMap: new Map(),
    });
    const rootHtml = extractRootHtml(srcDoc);
    expect(rootHtml).not.toContain('target=');
    expect(rootHtml).not.toContain('rel=');
  });
});
