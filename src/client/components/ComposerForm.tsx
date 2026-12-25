import { useEffect, useRef, useState } from 'react';
import { Paperclip, Send, Trash2, X } from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailFull } from '../../shared/jmap-types.js';
import type { JmapClient } from '../jmap/client.js';
import {
  renderMarkdownToEmailHtml,
  type ComposePayload,
  type UploadedAttachment,
} from '../jmap/compose.js';
import { getQuickAliases, parseRecipientList } from '../utils/contacts.js';
import { formatFileSize } from '../utils/format.js';

interface ComposerFormProps {
  config: ClientConfig;
  client: JmapClient;
  initialTo?: string;
  initialCc?: string;
  initialSubject?: string;
  initialBody?: string;
  replyToEmail?: EmailFull;
  hideSubject?: boolean;
  autoFocusBody?: boolean;
  borderless?: boolean;
  onSend: (payload: ComposePayload) => Promise<void>;
  onCancel: () => void;
}

export function ComposerForm({
  config,
  client,
  initialTo = '',
  initialCc = '',
  initialSubject = '',
  initialBody = '',
  replyToEmail,
  hideSubject = false,
  autoFocusBody = false,
  borderless = false,
  onSend,
  onCancel,
}: ComposerFormProps) {
  const [toInput, setToInput] = useState(initialTo);
  const [ccInput, setCcInput] = useState(initialCc);
  const [showCc, setShowCc] = useState(Boolean(initialCc));
  const [subject, setSubject] = useState(initialSubject);
  const [body, setBody] = useState(initialBody);
  const [tab, setTab] = useState<'write' | 'preview'>('write');
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);
  const quickAliases = getQuickAliases(config);

  useEffect(() => {
    if (autoFocusBody) {
      bodyRef.current?.focus();
    }
  }, [autoFocusBody]);

  const addShorthandRecipient = (shorthand: string) => {
    const tokens = toInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!tokens.some((t) => t.toLowerCase() === shorthand.toLowerCase())) {
      setToInput([...tokens, shorthand].join(', '));
    }
  };

  const handleUploadFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const uploaded: UploadedAttachment[] = [];
      for (const file of arr) {
        const res = await client.uploadBlob(file);
        uploaded.push({
          blobId: res.blobId,
          name: file.name || 'attachment',
          type: res.type || file.type || 'application/octet-stream',
          size: res.size || file.size,
        });
      }
      setAttachments((prev) => [...prev, ...uploaded]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to upload attachment');
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = async () => {
    if (sending || uploading) return;
    const to = parseRecipientList(toInput, config);
    const cc = parseRecipientList(ccInput, config);
    if (to.length === 0) {
      setError('Enter at least one recipient (e.g. quartz, macmini, or user@domain).');
      return;
    }

    setSending(true);
    setError(null);
    try {
      await onSend({
        to,
        cc,
        subject: subject.trim() || '(no subject)',
        markdownBody: body,
        attachments,
        replyToEmail,
      });
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send message');
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      handleSubmit();
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      e.preventDefault();
      handleUploadFiles(items);
    }
  };

  return (
    <div
      onKeyDown={handleKeyDown}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files.length > 0) {
          handleUploadFiles(e.dataTransfer.files);
        }
      }}
      className={`flex flex-col bg-[var(--surface)] transition-colors ${
        borderless
          ? dragOver
            ? 'ring-2 ring-inset ring-[var(--accent)]/40'
            : ''
          : `rounded-xl border ${
              dragOver ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/30' : 'border-[var(--border)]'
            }`
      }`}
    >
      {/* Recipients */}
      <div className="px-3.5 py-2 border-b border-[var(--border)] space-y-1.5">
        <div className="flex items-center gap-2 text-sm">
          <label className="text-xs font-medium text-[var(--fg-muted)] w-10 shrink-0">To</label>
          <input
            type="text"
            value={toInput}
            onChange={(e) => setToInput(e.target.value)}
            placeholder="quartz, macmini, or email@domain"
            className="flex-1 bg-transparent text-sm text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)]"
          />
          {!showCc && (
            <button
              type="button"
              onClick={() => setShowCc(true)}
              className="text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
            >
              Cc
            </button>
          )}
        </div>

        {/* Quick shorthand chips (only show aliases not already in To) */}
        {(() => {
          const currentTokens = new Set(
            toInput
              .split(/[,;\n]+/)
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean),
          );
          const available = quickAliases.filter(
            (a) => !currentTokens.has(a.shorthand.toLowerCase()) && !currentTokens.has(a.email.toLowerCase()),
          );
          if (available.length === 0) return null;
          return (
            <div className="flex items-center gap-1.5 pl-12">
              {available.map((a) => (
                <button
                  key={a.email}
                  type="button"
                  onClick={() => addShorthandRecipient(a.shorthand)}
                  className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--surface-hover)] hover:bg-[var(--accent-bg)] hover:text-[var(--accent)] text-[var(--fg-muted)] transition-colors cursor-pointer"
                >
                  +{a.shorthand}
                </button>
              ))}
            </div>
          );
        })()}

        {showCc && (
          <div className="flex items-center gap-2 text-sm pt-1 border-t border-[var(--border)]/60">
            <label className="text-xs font-medium text-[var(--fg-muted)] w-10 shrink-0">Cc</label>
            <input
              type="text"
              value={ccInput}
              onChange={(e) => setCcInput(e.target.value)}
              placeholder="Optional Cc recipients"
              className="flex-1 bg-transparent text-sm text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)]"
            />
          </div>
        )}
      </div>

      {/* Subject */}
      {!hideSubject && (
        <div className="px-3.5 py-2 border-b border-[var(--border)] flex items-center gap-2">
          <label className="text-xs font-medium text-[var(--fg-muted)] w-10 shrink-0">Subj</label>
          <input
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Subject"
            className="flex-1 bg-transparent text-sm font-medium text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)]"
          />
        </div>
      )}

      {/* Write / Preview tabs */}
      <div className="px-3.5 pt-2 flex items-center justify-between text-xs text-[var(--fg-muted)]">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setTab('write')}
            className={`px-2 py-0.5 rounded font-medium cursor-pointer ${
              tab === 'write' ? 'bg-[var(--surface-hover)] text-[var(--fg)]' : 'hover:text-[var(--fg)]'
            }`}
          >
            Write (Markdown)
          </button>
          <button
            type="button"
            onClick={() => setTab('preview')}
            className={`px-2 py-0.5 rounded font-medium cursor-pointer ${
              tab === 'preview' ? 'bg-[var(--surface-hover)] text-[var(--fg)]' : 'hover:text-[var(--fg)]'
            }`}
          >
            Preview
          </button>
        </div>
        <span className="text-[11px] text-[var(--fg-subtle)]">Ctrl+Enter to send · drop or paste files</span>
      </div>

      {/* Body */}
      <div className="p-3.5">
        {tab === 'write' ? (
          <textarea
            ref={bodyRef}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            onPaste={handlePaste}
            rows={6}
            placeholder="Write your message in Markdown…"
            className="w-full bg-transparent text-sm leading-relaxed text-[var(--fg)] outline-none resize-y min-h-[120px] placeholder:text-[var(--fg-subtle)]"
          />
        ) : (
          <div
            className="min-h-[120px] max-h-[300px] overflow-y-auto rounded-lg bg-[var(--bg)] text-[var(--fg)] p-3 border border-[var(--border)] text-sm"
            dangerouslySetInnerHTML={{
              __html: body.trim() ? renderMarkdownToEmailHtml(body) : '<p style="color:#94a3b8">Nothing to preview</p>',
            }}
          />
        )}

        {/* Uploaded attachments */}
        {attachments.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {attachments.map((att, idx) => (
              <span
                key={`${att.blobId}-${idx}`}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--surface-hover)] text-xs text-[var(--fg)]"
              >
                <Paperclip className="w-3 h-3 text-[var(--fg-muted)]" />
                <span className="max-w-[180px] truncate">{att.name}</span>
                <span className="text-[var(--fg-muted)]">({formatFileSize(att.size)})</span>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                  aria-label={`Remove ${att.name}`}
                  className="hover:text-[var(--danger)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {error && <div className="mt-2 text-xs text-[var(--danger)]">{error}</div>}
      </div>

      {/* Footer actions */}
      <div className="px-3.5 py-2.5 border-t border-[var(--border)] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={sending || uploading}
            onClick={handleSubmit}
            className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-[var(--accent)] text-white text-sm font-medium hover:brightness-110 disabled:opacity-50 cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            {sending ? 'Sending…' : 'Send'}
          </button>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) handleUploadFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            title="Attach files"
            className="p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] cursor-pointer"
          >
            <Paperclip className="w-4 h-4" />
          </button>
          {uploading && <span className="text-xs text-[var(--fg-muted)]">Uploading…</span>}
        </div>

        <button
          type="button"
          onClick={onCancel}
          title="Discard"
          className="p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--danger)] hover:bg-[var(--surface-hover)] cursor-pointer"
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
