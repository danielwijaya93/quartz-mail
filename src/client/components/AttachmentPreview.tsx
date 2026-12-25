import { useEffect, useRef } from 'react';
import { Download, X } from 'lucide-react';
import type { EmailBodyPart } from '../../shared/jmap-types.js';
import type { JmapClient } from '../jmap/client.js';
import { formatFileSize } from '../utils/format.js';

interface AttachmentPreviewProps {
  attachment: EmailBodyPart | null;
  client: JmapClient;
  onClose: () => void;
}

export function AttachmentPreview({ attachment, client, onClose }: AttachmentPreviewProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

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
  const mime = (attachment?.type.split(';')[0] ?? '').trim().toLowerCase();
  const inlineUrl = attachment?.blobId ? client.buildDownloadUrl(attachment.blobId, name, attachment.type, false) : '';
  const downloadUrl = attachment?.blobId
    ? client.buildDownloadUrl(attachment.blobId, name, attachment.type, true)
    : '';

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="att-preview-title"
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
      className="m-auto w-[min(900px,92vw)] max-h-[88vh] rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] p-0 shadow-2xl overflow-hidden"
    >
      {attachment && (
        <div className="flex flex-col max-h-[88vh]">
          <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)]">
            <div className="min-w-0">
              <h1 id="att-preview-title" className="text-sm font-semibold truncate">
                {name}
              </h1>
              <div className="text-xs text-[var(--fg-muted)]">
                {mime} · {formatFileSize(attachment.size)}
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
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

          <div className="flex-1 overflow-auto p-4 flex items-center justify-center bg-[var(--bg)] min-h-[300px]">
            {mime.startsWith('image/') ? (
              <img src={inlineUrl} alt={name} className="max-w-full max-h-[72vh] object-contain rounded" />
            ) : mime === 'application/pdf' || mime === 'text/plain' ? (
              <iframe
                src={inlineUrl}
                title={name}
                className="w-full h-[72vh] border-0 rounded bg-white"
              />
            ) : (
              <div className="text-sm text-[var(--fg-muted)]">
                Preview not available for this file type. Use Download above.
              </div>
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
