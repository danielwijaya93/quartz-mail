import { INLINE_MIME_ALLOWLIST, isAttachmentPreviewable, normalizeMimeType } from '../../shared/mime.js';

const LIST_TIME_FMT = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const LIST_MONTH_DAY_FMT = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const LIST_MONTH_DAY_YEAR_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const FULL_DATE_TIME_FMT = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export function formatListTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';

  const diffMs = now.getTime() - date.getTime();
  if (diffMs >= 0 && diffMs < 60_000) {
    return 'just now';
  }
  if (diffMs >= 60_000 && diffMs < 60 * 60_000) {
    return `${Math.floor(diffMs / 60_000)}m ago`;
  }

  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay && diffMs >= 60 * 60_000 && diffMs < 6 * 60 * 60_000) {
    return `${Math.floor(diffMs / (60 * 60_000))}h ago`;
  }

  if (sameDay) {
    return LIST_TIME_FMT.format(date);
  }
  if (date.getFullYear() === now.getFullYear()) {
    return LIST_MONTH_DAY_FMT.format(date);
  }
  return LIST_MONTH_DAY_YEAR_FMT.format(date);
}

export function formatFullDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return FULL_DATE_TIME_FMT.format(date);
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isPreviewableMime(mime: string, filename?: string | null): boolean {
  if (filename) return isAttachmentPreviewable(mime, filename);
  return INLINE_MIME_ALLOWLIST.has(normalizeMimeType(mime));
}

/**
 * Strips raw Markdown punctuation from JMAP plain-text previews so inbox snippets read cleanly.
 */
export function cleanPreviewSnippet(raw: string): string {
  return raw
    .replace(/\|[-:\s|]+\|/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export type TextSegment = string | { url: string; label: string };

const PLAIN_URL_RE = /https?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)]$/;

export function linkifyPlainText(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(PLAIN_URL_RE)) {
    const start = match.index ?? 0;
    let rawUrl = match[0];

    // Trim trailing sentence punctuation while keeping balanced parentheses inside URLs
    while (TRAILING_PUNCT_RE.test(rawUrl)) {
      const lastChar = rawUrl[rawUrl.length - 1]!;
      if (lastChar === ')' && countChar(rawUrl, '(') >= countChar(rawUrl, ')')) {
        break;
      }
      rawUrl = rawUrl.slice(0, -1);
    }

    if (start > lastIndex) {
      segments.push(text.slice(lastIndex, start));
    }
    if (rawUrl) {
      segments.push({ url: rawUrl, label: rawUrl });
    }
    lastIndex = start + rawUrl.length;
  }

  if (lastIndex < text.length) {
    segments.push(text.slice(lastIndex));
  }
  return segments;
}

function countChar(str: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) n++;
  }
  return n;
}
