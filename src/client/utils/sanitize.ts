import DOMPurify from 'dompurify';
import type { EmailBodyPart } from '../../shared/jmap-types.js';

export interface SanitizedEmailHtml {
  srcDoc: string;
  hasBlockedRemoteImages: boolean;
  usedInlineCids: Set<string>;
}

const REMOTE_URL_RE = /^https?:\/\//i;
const REMOTE_URL_IN_SRCSET_RE = /https?:\/\/[^\s,]+/i;
const TRANSPARENT_GIF_DATA_URI =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

function stripRemoteCssUrls(css: string): { value: string; blocked: boolean } {
  let blocked = false;
  const value = css.replace(/url\(\s*(['"]?)\s*https?:\/\/[^)]+\)/gi, () => {
    blocked = true;
    return 'none';
  });
  return { value, blocked };
}

export const HEIGHT_REPORTER_SCRIPT =
  '(function(){var last=0;function report(){var r=document.getElementById("__qm_root");var h=r?Math.ceil(r.getBoundingClientRect().height):Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0);if(h>0&&h!==last){last=h;parent.postMessage({type:"quartz-mail:height",height:h},"*");}}function wireCopy(){var pres=document.querySelectorAll("#__qm_root pre");for(var i=0;i<pres.length;i++){var p=pres[i];if(p.dataset.qmCopy)continue;p.dataset.qmCopy="1";var txt=(p.querySelector("code")||p).innerText||"";p.style.position="relative";var b=document.createElement("button");b.type="button";b.className="__qm_copy_btn";b.textContent="Copy";(function(t,btn){btn.addEventListener("click",function(){parent.postMessage({type:"quartz-mail:copy",text:t},"*");btn.textContent="Copied";setTimeout(function(){btn.textContent="Copy";},1500);});})(txt,b);p.appendChild(b);}}window.addEventListener("load",report);if(window.ResizeObserver){var el=document.getElementById("__qm_root")||document.documentElement;new ResizeObserver(report).observe(el);}wireCopy();report();})();';

// Keep in sync with base64(SHA-256(HEIGHT_REPORTER_SCRIPT)) — verified in tests/security.test.ts
export const HEIGHT_REPORTER_SCRIPT_SHA256 = 'VvDVP9QE+eygXF57ZoLIDxAvwed2CQir5QQ8+q3YJQc=';

function getDefaultOrigin(): string | undefined {
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return window.location.origin;
  }
  return undefined;
}

export function buildCidMap(
  attachments: EmailBodyPart[] | undefined,
  buildDownloadUrl: (blobId: string, name: string, type: string) => string,
  origin: string | undefined = getDefaultOrigin(),
): Map<string, string> {
  const map = new Map<string, string>();
  if (!attachments) return map;
  for (const att of attachments) {
    if (att.cid && att.blobId) {
      const cleanCid = att.cid.replace(/^<|>$/g, '').trim().toLowerCase();
      if (cleanCid) {
        const rawUrl = buildDownloadUrl(att.blobId, att.name || 'inline', att.type);
        let resolvedUrl = rawUrl;
        if (origin) {
          try {
            resolvedUrl = new URL(rawUrl, origin).href;
          } catch {
            resolvedUrl = rawUrl;
          }
        }
        map.set(cleanCid, resolvedUrl);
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
    appOrigin?: string;
  },
): SanitizedEmailHtml {
  let hasBlockedRemoteImages = false;
  const usedInlineCids = new Set<string>();

  // Single DOMPurify pass with a scoped afterSanitizeAttributes hook (removed in finally).
  // Eliminates post-sanitize regex passes over serialized HTML.
  const sanitizeHook = (node: Element) => {
    const tag = node.tagName.toLowerCase();

    if (!options.allowRemoteImages) {
      if (tag === 'style' && node.textContent) {
        const stripped = stripRemoteCssUrls(node.textContent);
        if (stripped.blocked) {
          hasBlockedRemoteImages = true;
          node.textContent = stripped.value;
        }
      }
      const styleAttr = node.getAttribute('style');
      if (styleAttr) {
        const stripped = stripRemoteCssUrls(styleAttr);
        if (stripped.blocked) {
          hasBlockedRemoteImages = true;
          node.setAttribute('style', stripped.value);
        }
      }
    }

    if (tag === 'img' || tag === 'source') {
      const rawSrc = node.getAttribute('src');
      if (rawSrc !== null) {
        const trimmed = rawSrc.trim();
        if (trimmed.toLowerCase().startsWith('cid:')) {
          const cid = trimmed.slice(4).replace(/^<|>$/g, '').trim().toLowerCase();
          const mapped = options.cidMap.get(cid);
          if (mapped) {
            usedInlineCids.add(cid);
            node.setAttribute('src', mapped);
          } else {
            node.setAttribute('src', '');
          }
        } else if (REMOTE_URL_RE.test(trimmed)) {
          if (!options.allowRemoteImages) {
            hasBlockedRemoteImages = true;
            node.setAttribute('src', TRANSPARENT_GIF_DATA_URI);
            node.setAttribute('data-blocked-src', trimmed);
          } else {
            node.setAttribute('src', trimmed);
          }
        }
      }

      if (!options.allowRemoteImages) {
        const rawSrcset = node.getAttribute('srcset');
        if (rawSrcset !== null) {
          const blockedMatch = REMOTE_URL_IN_SRCSET_RE.exec(rawSrcset);
          if (blockedMatch) {
            hasBlockedRemoteImages = true;
            node.removeAttribute('srcset');
            if (!node.hasAttribute('data-blocked-src')) {
              node.setAttribute('data-blocked-src', blockedMatch[0]);
            }
            if (!node.hasAttribute('src')) {
              node.setAttribute('src', TRANSPARENT_GIF_DATA_URI);
            }
          }
        }
      }
    }

    if (tag === 'a' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  };

  let processed: string;
  DOMPurify.addHook('afterSanitizeAttributes', sanitizeHook);
  try {
    processed = DOMPurify.sanitize(rawHtml, {
      USE_PROFILES: { html: true },
      ADD_TAGS: ['style'],
      FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'meta', 'base'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'formaction'],
      ALLOW_UNKNOWN_PROTOCOLS: true, // needed so cid: isn't stripped before our hook runs
    });
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes', sanitizeHook);
  }

  let originToken = "'self'";
  const candidateOrigin = options.appOrigin ?? getDefaultOrigin();
  if (candidateOrigin) {
    try {
      const parsed = new URL(candidateOrigin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        originToken = parsed.origin;
      }
    } catch {
      // Keep 'self' fallback
    }
  }

  const imgSrcPolicy = options.allowRemoteImages
    ? `${originToken} data: blob: https: http:`
    : `${originToken} data: blob:`;
  // The iframe sandbox deliberately omits allow-same-origin, so the parent
  // cannot read contentDocument to auto-resize. Instead this one trusted,
  // hash-pinned reporter script posts its height to the parent (which
  // validates event.source).
  const csp = `script-src 'sha256-${HEIGHT_REPORTER_SCRIPT_SHA256}'; default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrcPolicy}; font-src data:;`;

  const bg = options.isDarkSurface ? '#16181d' : '#ffffff';
  const fg = options.isDarkSurface ? '#e4e4e7' : '#1f2937';
  const linkColor = options.isDarkSurface ? '#60a5fa' : '#2563eb';
  const borderColor = options.isDarkSurface ? '#2e323d' : '#e5e7eb';
  const codeBg = options.isDarkSurface ? '#232732' : '#f3f4f6';
  const copyBtnBg = options.isDarkSurface ? '#334155' : '#e2e8f0';
  const copyBtnFg = options.isDarkSurface ? '#f1f5f9' : '#0f172a';
  // Refined dark-mode CSS: keeps body/structural blocks dark & readable without
  // wiping explicit background/text colors on badges, diff spans, <mark>, <ins>, <del>.
  const darkOverrideCss = options.isDarkSurface
    ? `
  body {
    background-color: ${bg};
    color: ${fg};
  }
  p, li, td, th, h1, h2, h3, h4, h5, h6 {
    color: inherit;
  }
  pre {
    background-color: ${codeBg};
    color: #f1f5f9;
  }
  code {
    background-color: ${codeBg};
    color: #f1f5f9;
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
  #__qm_root {
    display: flow-root;
    padding-bottom: 6px;
  }
  #__qm_root > table {
    display: block;
    overflow-x: auto;
    max-width: 100%;
    margin: 0.5em 0;
  }
  a { color: ${linkColor} !important; }
  img { max-width: 100%; height: auto; }
  pre, code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    background: ${codeBg};
    border-radius: 4px;
  }
  code { padding: 0.15em 0.35em; font-size: 0.9em; }
  pre { padding: 12px; padding-right: 60px; overflow-x: auto; position: relative; }
  pre code { padding: 0; background: transparent !important; }
  .__qm_copy_btn {
    position: absolute;
    top: 8px;
    right: 8px;
    padding: 2px 8px;
    font-size: 11px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    border: 1px solid ${borderColor};
    border-radius: 5px;
    background: ${copyBtnBg};
    color: ${copyBtnFg};
    cursor: pointer;
    opacity: 0.8;
  }
  .__qm_copy_btn:hover { opacity: 1; }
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
<body><div id="__qm_root">${processed}</div><script>${HEIGHT_REPORTER_SCRIPT}</script></body>
</html>`;

  return { srcDoc, hasBlockedRemoteImages, usedInlineCids };
}
