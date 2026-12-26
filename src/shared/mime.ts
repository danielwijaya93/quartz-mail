export const INLINE_MIME_ALLOWLIST = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
]);

export const SAFE_TEXT_CODE_MIMES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'text/x-diff',
  'text/x-patch',
  'text/x-python',
  'text/x-shellscript',
  'text/x-sh',
  'text/css',
  'text/javascript',
  'application/json',
  'application/javascript',
  'application/x-yaml',
  'text/yaml',
  'application/toml',
]);

export const SAFE_TEXT_CODE_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.tsv',
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.sh',
  '.bash',
  '.zsh',
  '.diff',
  '.patch',
  '.log',
  '.txt',
  '.yaml',
  '.yml',
  '.toml',
  '.sql',
  '.go',
  '.rs',
  '.css',
  '.ini',
  '.conf',
]);

const NEVER_INLINE_MIMES = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml']);
const NEVER_TEXT_PREVIEW_EXTS = new Set(['.html', '.htm', '.xhtml', '.svg']);

export function normalizeMimeType(mime: string): string {
  return (mime.split(';')[0] ?? '').trim().toLowerCase();
}

export function getFileExtension(filename: string | null | undefined): string {
  if (!filename) return '';
  const trimmed = filename.trim().toLowerCase();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot);
}

export function isRasterImageMime(mime: string): boolean {
  const base = normalizeMimeType(mime);
  return base === 'image/png' || base === 'image/jpeg' || base === 'image/gif' || base === 'image/webp';
}

export function isTextCodePreviewable(mime: string, filename?: string | null): boolean {
  const base = normalizeMimeType(mime);
  const ext = getFileExtension(filename);
  if (NEVER_INLINE_MIMES.has(base) || NEVER_TEXT_PREVIEW_EXTS.has(ext)) {
    return false;
  }
  if (SAFE_TEXT_CODE_MIMES.has(base)) return true;
  if (ext && SAFE_TEXT_CODE_EXTENSIONS.has(ext)) return true;
  return false;
}

export function isAttachmentPreviewable(mime: string, filename?: string | null): boolean {
  const base = normalizeMimeType(mime);
  if (NEVER_INLINE_MIMES.has(base)) return false;
  return isRasterImageMime(base) || base === 'application/pdf' || isTextCodePreviewable(base, filename);
}
