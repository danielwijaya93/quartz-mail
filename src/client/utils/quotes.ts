export interface SplitQuoteResult {
  main: string;
  quoted: string | null;
}

const PLAIN_QUOTE_HEADER_RE = /^(On .+ wrote:|-{2,}\s*Original Message\s*-{2,}|From:\s+.+)$/i;

/**
 * Splits a plain-text email into the new message and trailing quoted reply history.
 * Conservative: only splits when a classic reply attribution header or trailing `>` block is present.
 */
export function splitPlainTextQuotes(text: string): SplitQuoteResult {
  const lines = text.replace(/\r\n/g, '\n').split('\n');

  // 1. Look for "On ... wrote:" followed by quoted lines
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (PLAIN_QUOTE_HEADER_RE.test(line)) {
      const rest = lines.slice(i + 1);
      const hasQuotedLines = rest.some((l) => l.trim().startsWith('>'));
      if (hasQuotedLines || line.toLowerCase().includes('original message')) {
        const main = lines.slice(0, i).join('\n').trimEnd();
        const quoted = lines.slice(i).join('\n').trim();
        if (main.length > 0 && quoted.length > 0) {
          return { main, quoted };
        }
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
