export interface SplitQuoteResult {
  main: string;
  quoted: string | null;
}

const ON_WROTE_RE = /^On .+ wrote:$/i;
const ORIGINAL_MESSAGE_RE = /^-{2,}\s*Original Message\s*-{2,}$/i;
const FROM_HEADER_RE = /^From:\s+.+$/i;
const FOLLOW_UP_HEADER_RE = /^(Sent|Date|To|Cc|Subject):\s+.+$/i;

function hasFromQuoteContext(lines: string[], fromIndex: number, lastQuotedIndex: number): boolean {
  if (lastQuotedIndex <= fromIndex) return false;
  for (let j = fromIndex + 1; j < lines.length; j++) {
    const next = lines[j]!.trim();
    if (next === '') continue;
    return next.startsWith('>') || FOLLOW_UP_HEADER_RE.test(next);
  }
  return false;
}

/**
 * Splits a plain-text email into the new message and trailing quoted reply history.
 * Conservative: only splits when a classic reply attribution header or trailing `>` block is present.
 */
export function splitPlainTextQuotes(text: string): SplitQuoteResult {
  const lines = text.replace(/\r\n/g, '\n').split('\n');

  // Single O(n) pass to locate the last `>`-quoted line so header checks stay O(n).
  let lastQuotedIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.trim().startsWith('>')) {
      lastQuotedIndex = i;
      break;
    }
  }

  // 1. Look for classic reply attribution headers followed by quoted lines
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const isSplitHeader =
      ORIGINAL_MESSAGE_RE.test(line) ||
      (ON_WROTE_RE.test(line) && lastQuotedIndex > i) ||
      (FROM_HEADER_RE.test(line) && hasFromQuoteContext(lines, i, lastQuotedIndex));

    if (isSplitHeader) {
      const main = lines.slice(0, i).join('\n').trimEnd();
      const quoted = lines.slice(i).join('\n').trim();
      if (main.length > 0 && quoted.length > 0) {
        return { main, quoted };
      }
    }
  }

  // 2. Fallback: trailing block of >= 2 `>` lines at the very end of the email
  let end = lines.length - 1;
  while (end >= 0 && lines[end]!.trim() === '') end--;
  let start = end;
  while (start >= 0 && lines[start]!.trim().startsWith('>')) start--;
  const quotedCount = end - start;
  if (quotedCount >= 2 && start >= 0) {
    const main = lines.slice(0, start + 1).join('\n').trimEnd();
    const quoted = lines.slice(start + 1, end + 1).join('\n').trim();
    if (main.length > 0 && quoted.length > 0) {
      return { main, quoted };
    }
  }

  return { main: text, quoted: null };
}

/**
 * Conservatively splits known email client quote containers in HTML.
 * NEVER collapses arbitrary <blockquote> elements (Markdown emails use <blockquote> for content).
 */
export function splitHtmlQuotes(html: string): SplitQuoteResult {
  const markers = [
    /<div\s+[^>]*class=["'][^"']*\bgmail_quote\b[^"']*["'][^>]*>/i,
    /<div\s+[^>]*class=["'][^"']*\bmoz-cite-prefix\b[^"']*["'][^>]*>/i,
    /<div\s+[^>]*id=["']divRplyFwdMsg["'][^>]*>/i,
  ];

  for (const re of markers) {
    const match = re.exec(html);
    if (match && match.index > 0) {
      const main = html.slice(0, match.index).trim();
      const quoted = html.slice(match.index).trim();
      if (main.length > 0 && quoted.length > 0) {
        return { main, quoted };
      }
    }
  }

  return { main: html, quoted: null };
}
