import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, X } from 'lucide-react';
import type { EmailBodyPart } from '../../shared/jmap-types.js';
import { isRasterImageMime, isTextCodePreviewable, normalizeMimeType } from '../../shared/mime.js';
import type { JmapClient } from '../jmap/client.js';
import { formatFileSize } from '../utils/format.js';

const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;

interface AttachmentPreviewProps {
  attachment: EmailBodyPart | null;
  client: JmapClient;
  onClose: () => void;
}

export function AttachmentPreview({ attachment, client, onClose }: AttachmentPreviewProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textTruncated, setTextTruncated] = useState(false);
  const [textLoading, setTextLoading] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (attachment && !dialog.open) {
      dialog.showModal();
    } else if (!attachment && dialog.open) {
      dialog.close();
    }
  }, [attachment]);

  // Fallback light-dismiss when browser lacks native `closedby="any"`
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) dialog.close();
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  const name = attachment?.name || 'attachment';
  const mime = normalizeMimeType(attachment?.type ?? '');
  const isImage = isRasterImageMime(mime);
  const isPdf = mime === 'application/pdf';
  const isTextCode = Boolean(attachment) && isTextCodePreviewable(mime, name);

  const inlineUrl = attachment?.blobId ? client.buildDownloadUrl(attachment.blobId, name, attachment.type, false) : '';
  const downloadUrl = attachment?.blobId
    ? client.buildDownloadUrl(attachment.blobId, name, attachment.type, true)
    : '';

  // Safely fetch text/code attachments and render inside React <pre> (zero iframe XSS risk + native dark mode)
  useEffect(() => {
    if (!attachment || !isTextCode || !downloadUrl) {
      setTextContent(null);
      setTextTruncated(false);
      setTextError(null);
      setTextLoading(false);
      return;
    }

    const controller = new AbortController();
    setTextLoading(true);
    setTextError(null);
    setTextContent(null);
    setTextTruncated(false);

    (async () => {
      try {
        const res = await fetch(downloadUrl, { signal: controller.signal });
        if (!res.ok) throw new Error(`Failed to load file (${res.status})`);
        if (!res.body) {
          const text = await res.text();
          setTextContent(text.slice(0, MAX_TEXT_PREVIEW_BYTES));
          setTextTruncated(text.length > MAX_TEXT_PREVIEW_BYTES);
          return;
        }
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        let truncated = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (total + value.byteLength > MAX_TEXT_PREVIEW_BYTES) {
            const remaining = MAX_TEXT_PREVIEW_BYTES - total;
            if (remaining > 0) chunks.push(value.subarray(0, remaining));
            truncated = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
        const combined = new Uint8Array(chunks.reduce((acc, c) => acc + c.byteLength, 0));
        let offset = 0;
        for (const c of chunks) {
          combined.set(c, offset);
          offset += c.byteLength;
        }
        setTextContent(new TextDecoder('utf-8', { fatal: false }).decode(combined));
        setTextTruncated(truncated);
      } catch (err) {
        if (!controller.signal.aborted) {
          setTextError(err instanceof Error ? err.message : 'Failed to preview file');
        }
      } finally {
        if (!controller.signal.aborted) setTextLoading(false);
      }
    })();

    return () => controller.abort();
  }, [attachment, downloadUrl, isTextCode]);

  const handleCopyText = async () => {
    if (!textContent) return;
    try {
      await navigator.clipboard.writeText(textContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked
    }
  };

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="att-preview-title"
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
      className="m-auto w-[min(920px,94vw)] max-h-[88vh] rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] p-0 shadow-2xl overflow-hidden"
    >
      {attachment && (
        <div className="flex flex-col max-h-[88vh]">
          <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)] gap-3">
            <div className="min-w-0">
              <h1 id="att-preview-title" className="text-sm font-semibold truncate">
                {name}
              </h1>
              <div className="text-xs text-[var(--fg-muted)]">
                {mime || 'application/octet-stream'} · {formatFileSize(attachment.size)}
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {isTextCode && textContent !== null && (
                <button
                  type="button"
                  onClick={handleCopyText}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--surface-hover)] hover:bg-[var(--border)] text-xs font-medium cursor-pointer"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              )}
              <a
                href={downloadUrl}
                download={name}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--surface-hover)] hover:bg-[var(--border)] text-xs font-medium"
              >
                <Download className="w-3.5 h-3.5" />
                Download
              </a>
              <form method="dialog">
                <button
                  type="submit"
                  aria-label="Close preview"
                  className="p-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </form>
            </div>
          </div>

          <div className="flex-1 overflow-auto p-4 flex flex-col bg-[var(--bg)] min-h-[300px]">
            {isImage ? (
              <div className="flex-1 flex items-center justify-center">
                <img src={inlineUrl} alt={name} className="max-w-full max-h-[72vh] object-contain rounded" />
              </div>
            ) : isPdf ? (
              <iframe src={inlineUrl} title={name} className="w-full h-[72vh] border-0 rounded bg-white" />
            ) : isTextCode ? (
              textLoading ? (
                <div className="flex-1 flex items-center justify-center text-sm text-[var(--fg-muted)]">
                  Loading file preview…
                </div>
              ) : textError ? (
                <div className="flex-1 flex items-center justify-center text-sm text-[var(--danger)]">{textError}</div>
              ) : (
                <div className="flex-1 flex flex-col min-h-0">
                  {textTruncated && (
                    <div className="mb-2 px-3 py-1.5 rounded-lg bg-[var(--surface-hover)] text-xs text-[var(--fg-muted)]">
                      Preview truncated at 512 KB. Use Download above to view the full file.
                    </div>
                  )}
                  <pre className="flex-1 overflow-auto p-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] text-xs leading-relaxed font-mono whitespace-pre-wrap break-words m-0">
                    {textContent}
                  </pre>
                </div>
              )
            ) : (
              <div className="flex-1 flex items-center justify-center text-sm text-[var(--fg-muted)]">
                Preview not available for this file type. Use Download above.
              </div>
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
