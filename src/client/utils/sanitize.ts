import DOMPurify from 'dompurify';
import type { EmailBodyPart } from '../../shared/jmap-types.js';

export interface SanitizedEmailHtml {
  srcDoc: string;
  hasBlockedRemoteImages: boolean;
  usedInlineCids: Set<string>;
}

const REMOTE_URL_RE = /^https?:\/\//i;
const CSS_REMOTE_URL_RE = /url\(\s*(['"]?)\s*https?:\/\/[^)]+\)/gi;

const HEIGHT_REPORTER_SCRIPT =
  '(function(){function report(){var h=Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0);parent.postMessage({type:"quartz-mail:height",height:h},"*");}window.addEventListener("load",report);if(window.ResizeObserver){new ResizeObserver(report).observe(document.documentElement);}report();})();';

export function buildCidMap(
  attachments: EmailBodyPart[] | undefined,
  buildDownloadUrl: (blobId: string, name: string, type: string) => string,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!attachments) return map;
  for (const att of attachments) {
    if (att.cid && att.blobId) {
      const cleanCid = att.cid.replace(/^<|>$/g, '').trim().toLowerCase();
      if (cleanCid) {
        map.set(cleanCid, buildDownloadUrl(att.blobId, att.name || 'inline', att.type));
      }
    }
  }
  return map;
}

/**
 * Sanitizes email HTML and produces an isolated iframe srcDoc. The only
 * script allowed (by SHA-256 hash pin) is our own height reporter; email
 * markup/scripts remain inert under the opaque-origin sandbox.
 * - Resolves cid: inline images via buildDownloadUrl
 * - Blocks remote http(s): images & CSS url() unless allowRemoteImages is true
 * - Opens links in a new tab with rel="noopener noreferrer"
 */
export function prepareEmailIframeDoc(
  rawHtml: string,
  options: {
    allowRemoteImages: boolean;
    cidMap: Map<string, string>;
    isDarkSurface?: boolean;
  },
): SanitizedEmailHtml {
  let hasBlockedRemoteImages = false;
  const usedInlineCids = new Set<string>();

  // Sanitize first with DOMPurify (keep <style> inside sandboxed iframe, strip all scripts/events/forms)
  const clean = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ADD_TAGS: ['style'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'meta', 'base'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'formaction'],
    ALLOW_UNKNOWN_PROTOCOLS: true, // needed so cid: isn't stripped before our rewrite pass
  });

  // Rewrite cid: images, block remote images, and force external links to target=_blank
  let processed = clean;

  // Rewrite <img src="..."> and <source srcset="...">
  processed = processed.replace(
    /(<(?:img|source)\b[^>]*?\bsrc\s*=\s*)(["'])([^"']*)\2/gi,
    (_full, prefix: string, quote: string, src: string) => {
      const trimmed = src.trim();
      if (trimmed.toLowerCase().startsWith('cid:')) {
        const cid = trimmed.slice(4).replace(/^<|>$/g, '').trim().toLowerCase();
        const mapped = options.cidMap.get(cid);
        if (mapped) {
          usedInlineCids.add(cid);
          return `${prefix}${quote}${mapped}${quote}`;
        }
        return `${prefix}${quote}${quote}`;
      }
      if (REMOTE_URL_RE.test(trimmed)) {
        if (!options.allowRemoteImages) {
          hasBlockedRemoteImages = true;
          return `${prefix}${quote}data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==${quote} data-blocked-src=${quote}${trimmed}${quote}`;
        }
      }
      return `${prefix}${quote}${trimmed}${quote}`;
    },
  );

  // Strip remote CSS url(...) if remote images are blocked
  if (!options.allowRemoteImages && CSS_REMOTE_URL_RE.test(processed)) {
    hasBlockedRemoteImages = true;
    processed = processed.replace(CSS_REMOTE_URL_RE, 'none');
  }

  // Ensure links open in a new tab safely
  processed = processed.replace(/<a\b([^>]*)>/gi, (_full, attrs: string) => {
    const cleaned = attrs
      .replace(/\btarget\s*=\s*["'][^"']*["']/gi, '')
      .replace(/\brel\s*=\s*["'][^"']*["']/gi, '');
    return `<a${cleaned} target="_blank" rel="noopener noreferrer">`;
  });

  const imgSrcPolicy = options.allowRemoteImages ? "'self' data: blob: https: http:" : "'self' data: blob:";
  // The iframe sandbox deliberately omits allow-same-origin, so the parent
  // cannot read contentDocument to auto-resize. Instead this one trusted,
  // hash-pinned reporter script posts its height to the parent (which
  // validates event.source). Keep HEIGHT_REPORTER_SCRIPT_SHA256 in sync:
  // base64(SHA-256(HEIGHT_REPORTER_SCRIPT)).
  const csp = `script-src 'sha256-+JuEJ+M3N0buPH9lxd2voSMx78wBQ06d9mVvfCk5b7w='; default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrcPolicy}; font-src data:;`;

  const bg = options.isDarkSurface ? '#16181d' : '#ffffff';
  const fg = options.isDarkSurface ? '#e4e4e7' : '#1f2937';
  const linkColor = options.isDarkSurface ? '#60a5fa' : '#2563eb';
  const borderColor = options.isDarkSurface ? '#2e323d' : '#e5e7eb';
  const codeBg = options.isDarkSurface ? '#232732' : '#f3f4f6';
  const darkOverrideCss = options.isDarkSurface
    ? `
  body, div, p, li, span, td, th, h1, h2, h3, h4, h5, h6 {
    background-color: transparent !important;
    color: inherit !important;
  }
  code, pre {
    background-color: ${codeBg} !important;
    color: #f1f5f9 !important;
  }`
    : '';

  const srcDoc = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    background: ${bg};
    color: ${fg};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    font-size: 14px;
    line-height: 1.6;
    word-wrap: break-word;
    overflow-wrap: anywhere;
  }
  a { color: ${linkColor} !important; }
  img { max-width: 100%; height: auto; }
  pre, code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    background: ${codeBg};
    border-radius: 4px;
  }
  code { padding: 0.15em 0.35em; font-size: 0.9em; }
  pre { padding: 12px; overflow-x: auto; }
  pre code { padding: 0; background: transparent !important; }
  blockquote {
    margin: 0.75em 0;
    padding: 0.25em 1em;
    border-left: 3px solid ${borderColor};
    opacity: 0.88;
  }
  table { border-collapse: collapse; max-width: 100%; }
  th, td { border: 1px solid ${borderColor}; padding: 6px 10px; text-align: left; }
  hr { border: 0; border-top: 1px solid ${borderColor}; margin: 16px 0; }${darkOverrideCss}
</style>
</head>
<body>${processed}<script>${HEIGHT_REPORTER_SCRIPT}</script></body>
</html>`;

  return { srcDoc, hasBlockedRemoteImages, usedInlineCids };
}
