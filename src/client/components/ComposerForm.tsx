import { useEffect, useRef, useState } from 'react';
import { Paperclip, Send, Trash2, X } from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailAddress, EmailFull } from '../../shared/jmap-types.js';
import type { JmapClient } from '../jmap/client.js';
import type { ComposePayload, UploadedAttachment } from '../jmap/compose.js';
import { parseRecipientList } from '../utils/contacts.js';
import { formatFileSize } from '../utils/format.js';
import { RecipientInput } from './RecipientInput.js';

interface ComposerFormProps {
  config: ClientConfig;
  client: JmapClient;
  knownContacts?: EmailAddress[];
  initialTo?: EmailAddress[] | string;
  initialCc?: EmailAddress[] | string;
  initialSubject?: string;
  initialBody?: string;
  initialAttachments?: UploadedAttachment[];
  replyToEmail?: EmailFull;
  hideSubject?: boolean;
  autoFocusBody?: boolean;
  borderless?: boolean;
  fillHeight?: boolean;
  onSend: (payload: ComposePayload) => Promise<void>;
  onCancel: () => void;
}

function normalizeInitialRecipients(
  input: EmailAddress[] | string | undefined,
  config: ClientConfig,
): EmailAddress[] {
  if (!input) return [];
  if (typeof input === 'string') return parseRecipientList(input, config);
  const seen = new Set<string>();
  const out: EmailAddress[] = [];
  for (const addr of input) {
    const email = (addr.email || '').trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push({ name: addr.name ?? null, email });
  }
  return out;
}

export function ComposerForm({
  config,
  client,
  knownContacts = [],
  initialTo,
  initialCc,
  initialSubject = '',
  initialBody = '',
  initialAttachments,
  replyToEmail,
  hideSubject = false,
  autoFocusBody = false,
  borderless = false,
  fillHeight = false,
  onSend,
  onCancel,
}: ComposerFormProps) {
  const [toList, setToList] = useState<EmailAddress[]>(() => normalizeInitialRecipients(initialTo, config));
  const [ccList, setCcList] = useState<EmailAddress[]>(() => normalizeInitialRecipients(initialCc, config));
  const [toQuery, setToQuery] = useState('');
  const [ccQuery, setCcQuery] = useState('');
  const [recipientsFocused, setRecipientsFocused] = useState(
    () => !autoFocusBody && normalizeInitialRecipients(initialTo, config).length === 0,
  );

  const [subject, setSubject] = useState(initialSubject);
  const [body, setBody] = useState(initialBody);
  const [attachments, setAttachments] = useState<UploadedAttachment[]>(() => initialAttachments ?? []);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const dragDepthRef = useRef(0);
  const toInputRef = useRef<HTMLInputElement | null>(null);
  const resolvePendingRef = useRef<(() => { to: EmailAddress[]; cc: EmailAddress[] }) | null>(null);
  const subjectInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (autoFocusBody) {
      bodyRef.current?.focus();
    } else if (toList.length === 0) {
      toInputRef.current?.focus();
    } else if (!hideSubject && !initialSubject) {
      subjectInputRef.current?.focus();
    } else {
      bodyRef.current?.focus();
    }
    // Run only on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
    const { to: finalTo, cc: finalCc } = resolvePendingRef.current
      ? resolvePendingRef.current()
      : { to: toList, cc: ccList };

    if (finalTo.length === 0) {
      setError('Add at least one recipient.');
      setRecipientsFocused(true);
      setTimeout(() => toInputRef.current?.focus(), 0);
      return;
    }

    setSending(true);
    setError(null);
    try {
      await onSend({
        to: finalTo,
        cc: finalCc,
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
      onDragEnter={(e) => {
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragOver(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) {
          setDragOver(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragOver(false);
        if (e.dataTransfer.files.length > 0) {
          handleUploadFiles(e.dataTransfer.files);
        }
      }}
      className={`flex flex-col bg-[var(--surface)] transition-colors ${fillHeight ? 'flex-1 min-h-0' : ''} ${
        borderless
          ? dragOver
            ? 'ring-2 ring-inset ring-[var(--accent)]/40'
            : ''
          : `rounded-xl border ${
              dragOver ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/30' : 'border-[var(--border)]'
            }`
      }`}
    >
      <RecipientInput
        config={config}
        knownContacts={knownContacts}
        toList={toList}
        ccList={ccList}
        toQuery={toQuery}
        ccQuery={ccQuery}
        focused={recipientsFocused}
        onFocusedChange={setRecipientsFocused}
        onToListChange={setToList}
        onCcListChange={setCcList}
        onToQueryChange={setToQuery}
        onCcQueryChange={setCcQuery}
        toInputRef={toInputRef}
        onResolvePendingRef={resolvePendingRef}
      />

      {/* Subject — clean Gmail-style input without "Subj" label */}
      {!hideSubject && (
        <div className="px-4 py-2.5 border-b border-[var(--border)] shrink-0">
          <input
            ref={subjectInputRef}
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="Subject"
            className="w-full bg-transparent text-sm text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)]"
          />
        </div>
      )}

      {/* Message Body */}
      <div className={`px-4 py-3 flex flex-col ${fillHeight ? 'flex-1 min-h-0' : ''}`}>
        <textarea
          ref={bodyRef}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onPaste={handlePaste}
          rows={fillHeight ? undefined : 6}
          placeholder="Write your message…"
          className={`w-full bg-transparent text-sm leading-relaxed text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)] ${
            fillHeight ? 'flex-1 min-h-[160px] resize-none' : 'min-h-[120px] resize-y'
          }`}
        />

        {/* Uploaded attachments */}
        {attachments.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5 shrink-0">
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

        {error && <div className="mt-2 text-xs text-[var(--danger)] shrink-0">{error}</div>}
      </div>

      {/* Footer actions */}
      <div className="px-4 py-2.5 border-t border-[var(--border)] flex items-center justify-between shrink-0">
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
            title="Attach files (or drop / paste)"
            className="p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] cursor-pointer"
          >
            <Paperclip className="w-4 h-4" />
          </button>
          {uploading && <span className="text-xs text-[var(--fg-muted)]">Uploading…</span>}
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] text-[var(--fg-subtle)] hidden sm:inline">Ctrl+Enter to send</span>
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
    </div>
  );
}
