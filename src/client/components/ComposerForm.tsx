import { useEffect, useMemo, useRef, useState } from 'react';
import { Paperclip, Send, Trash2, X } from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailAddress, EmailFull } from '../../shared/jmap-types.js';
import type { JmapClient } from '../jmap/client.js';
import type { ComposePayload, UploadedAttachment } from '../jmap/compose.js';
import {
  expandRecipientToken,
  parseRecipientList,
  resolveDisplayContact,
} from '../utils/contacts.js';
import { formatFileSize } from '../utils/format.js';

interface ContactSuggestion {
  shorthand: string;
  label: string;
  email: string;
  initial: string;
  color: string;
}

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
  const [showCc, setShowCc] = useState(() => normalizeInitialRecipients(initialCc, config).length > 0);
  const [recipientsFocused, setRecipientsFocused] = useState(
    () => !autoFocusBody && normalizeInitialRecipients(initialTo, config).length === 0,
  );
  const [activeField, setActiveField] = useState<'to' | 'cc'>('to');
  const [highlightIdx, setHighlightIdx] = useState(0);

  const [subject, setSubject] = useState(initialSubject);
  const [body, setBody] = useState(initialBody);
  const [attachments, setAttachments] = useState<UploadedAttachment[]>(() => initialAttachments ?? []);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const recipientsContainerRef = useRef<HTMLDivElement | null>(null);
  const toInputRef = useRef<HTMLInputElement | null>(null);
  const ccInputRef = useRef<HTMLInputElement | null>(null);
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

  // Build deduplicated directory of autocomplete suggestions (aliases first, then seen inbox contacts)
  const directory = useMemo<ContactSuggestion[]>(() => {
    const seen = new Set<string>([config.accountEmail.toLowerCase()]);
    const out: ContactSuggestion[] = [];

    for (const alias of config.aliases) {
      const email = alias.email.toLowerCase();
      if (seen.has(email)) continue;
      seen.add(email);
      const display = resolveDisplayContact({ name: alias.label, email }, config);
      out.push({
        shorthand: display.shorthand,
        label: alias.label || display.shorthand,
        email,
        initial: display.initial,
        color: display.color,
      });
    }

    for (const addr of knownContacts) {
      const email = (addr.email || '').trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      const display = resolveDisplayContact(addr, config);
      out.push({
        shorthand: display.shorthand,
        label: addr.name?.trim() || display.shorthand,
        email,
        initial: display.initial,
        color: display.color,
      });
    }

    return out;
  }, [config, knownContacts]);

  const currentQuery = activeField === 'to' ? toQuery : ccQuery;
  const currentSelected = activeField === 'to' ? toList : ccList;

  const suggestions = useMemo(() => {
    const q = currentQuery.trim().toLowerCase();
    if (!q) return [];
    const selectedEmails = new Set(currentSelected.map((a) => a.email.toLowerCase()));
    return directory
      .filter(
        (c) =>
          !selectedEmails.has(c.email) &&
          (c.shorthand.toLowerCase().includes(q) ||
            c.label.toLowerCase().includes(q) ||
            c.email.includes(q)),
      )
      .slice(0, 6);
  }, [currentQuery, currentSelected, directory]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [currentQuery, activeField]);

  const addRecipient = (field: 'to' | 'cc', addr: EmailAddress) => {
    const setter = field === 'to' ? setToList : setCcList;
    setter((prev) =>
      prev.some((x) => x.email.toLowerCase() === addr.email.toLowerCase()) ? prev : [...prev, addr],
    );
    if (field === 'to') setToQuery('');
    else setCcQuery('');
  };

  const removeRecipient = (field: 'to' | 'cc', email: string) => {
    const setter = field === 'to' ? setToList : setCcList;
    setter((prev) => prev.filter((x) => x.email.toLowerCase() !== email.toLowerCase()));
  };

  const commitQueryOrSuggestion = (field: 'to' | 'cc'): boolean => {
    const q = (field === 'to' ? toQuery : ccQuery).trim();
    if (!q) return false;
    const picked = suggestions[highlightIdx];
    if (picked) {
      addRecipient(field, { name: picked.label, email: picked.email });
      return true;
    }
    const expanded = expandRecipientToken(q, config);
    if (expanded) {
      addRecipient(field, expanded);
      return true;
    }
    return false;
  };

  const handleRecipientKeyDown = (field: 'to' | 'cc', e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && suggestions.length > 0) {
      e.preventDefault();
      setHighlightIdx((i) => (i + 1) % suggestions.length);
      return;
    }
    if (e.key === 'ArrowUp' && suggestions.length > 0) {
      e.preventDefault();
      setHighlightIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
      return;
    }
    if (e.key === 'Tab') {
      const q = (field === 'to' ? toQuery : ccQuery).trim();
      if (q) {
        e.preventDefault();
        commitQueryOrSuggestion(field);
      }
      return;
    }
    if (e.key === 'Enter' || e.key === ',') {
      const q = (field === 'to' ? toQuery : ccQuery).trim();
      if (q) {
        e.preventDefault();
        commitQueryOrSuggestion(field);
      }
      return;
    }
    if (e.key === 'Backspace' && !(field === 'to' ? toQuery : ccQuery)) {
      const list = field === 'to' ? toList : ccList;
      const last = list[list.length - 1];
      if (last) {
        removeRecipient(field, last.email);
      }
    }
  };

  const handleRecipientsBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    // Only collapse when focus genuinely leaves the recipients container
    if (recipientsContainerRef.current?.contains(e.relatedTarget as Node | null)) {
      return;
    }
    if (toQuery.trim()) commitQueryOrSuggestion('to');
    if (ccQuery.trim()) commitQueryOrSuggestion('cc');
    setRecipientsFocused(false);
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
    // Commit any in-progress typed recipient before sending
    const finalTo = [...toList];
    if (toQuery.trim()) {
      const picked = activeField === 'to' ? suggestions[highlightIdx] : undefined;
      const resolved = picked
        ? { name: picked.label, email: picked.email }
        : expandRecipientToken(toQuery, config);
      if (resolved && !finalTo.some((x) => x.email.toLowerCase() === resolved.email.toLowerCase())) {
        finalTo.push(resolved);
      }
    }
    const finalCc = [...ccList];
    if (ccQuery.trim()) {
      const resolved = expandRecipientToken(ccQuery, config);
      if (resolved && !finalCc.some((x) => x.email.toLowerCase() === resolved.email.toLowerCase())) {
        finalCc.push(resolved);
      }
    }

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

  const renderChip = (field: 'to' | 'cc', addr: EmailAddress) => {
    const display = resolveDisplayContact(addr, config);
    return (
      <span
        key={addr.email}
        title={addr.email}
        className="inline-flex items-center gap-1.5 pl-1 pr-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--bg)] text-xs font-medium text-[var(--fg)]"
      >
        <span
          className="w-4 h-4 rounded-full text-[10px] font-semibold text-white flex items-center justify-center shrink-0"
          style={{ backgroundColor: display.color }}
        >
          {display.initial}
        </span>
        <span>{display.shorthand}</span>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => removeRecipient(field, addr.email)}
          aria-label={`Remove ${display.shorthand}`}
          className="text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
        >
          <X className="w-3 h-3" />
        </button>
      </span>
    );
  };

  const collapsedSummary = useMemo(() => {
    const toNames = toList.map((a) => resolveDisplayContact(a, config).shorthand);
    const ccNames = ccList.map((a) => resolveDisplayContact(a, config).shorthand);
    if (toNames.length === 0 && ccNames.length === 0) return null;
    return { toText: toNames.join(', '), ccText: ccNames.join(', ') };
  }, [ccList, config, toList]);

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
      {/* Recipients — collapses to a clean single line when not focused */}
      <div
        ref={recipientsContainerRef}
        onBlur={handleRecipientsBlur}
        className="relative border-b border-[var(--border)] shrink-0"
      >
        {!recipientsFocused ? (
          <button
            type="button"
            onClick={() => {
              setRecipientsFocused(true);
              setActiveField('to');
              setTimeout(() => toInputRef.current?.focus(), 0);
            }}
            className="w-full px-4 py-2.5 text-left text-sm flex items-center gap-2 hover:bg-[var(--surface-hover)]/40 transition-colors cursor-text"
          >
            {collapsedSummary ? (
              <span className="truncate text-[var(--fg)]">
                {collapsedSummary.toText}
                {collapsedSummary.ccText && (
                  <span className="text-[var(--fg-muted)] ml-2">Cc: {collapsedSummary.ccText}</span>
                )}
              </span>
            ) : (
              <span className="text-[var(--fg-subtle)]">Recipients</span>
            )}
          </button>
        ) : (
          <div className="px-4 py-2 space-y-1.5">
            {/* To row */}
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-[var(--fg-muted)] shrink-0">To</span>
              {toList.map((a) => renderChip('to', a))}
              <input
                ref={toInputRef}
                type="text"
                value={toQuery}
                onFocus={() => setActiveField('to')}
                onChange={(e) => setToQuery(e.target.value)}
                onKeyDown={(e) => handleRecipientKeyDown('to', e)}
                placeholder={toList.length === 0 ? 'quartz, macmini…' : ''}
                className="flex-1 min-w-[120px] bg-transparent text-sm text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)] py-0.5"
              />
              {!showCc && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setShowCc(true);
                    setActiveField('cc');
                    setTimeout(() => ccInputRef.current?.focus(), 0);
                  }}
                  className="text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer shrink-0"
                >
                  Cc
                </button>
              )}
            </div>

            {/* Cc row */}
            {showCc && (
              <div className="flex items-center gap-2 flex-wrap pt-1.5 border-t border-[var(--border)]/60">
                <span className="text-xs text-[var(--fg-muted)] shrink-0">Cc</span>
                {ccList.map((a) => renderChip('cc', a))}
                <input
                  ref={ccInputRef}
                  type="text"
                  value={ccQuery}
                  onFocus={() => setActiveField('cc')}
                  onChange={(e) => setCcQuery(e.target.value)}
                  onKeyDown={(e) => handleRecipientKeyDown('cc', e)}
                  placeholder={ccList.length === 0 ? 'Cc recipients' : ''}
                  className="flex-1 min-w-[120px] bg-transparent text-sm text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)] py-0.5"
                />
              </div>
            )}
          </div>
        )}

        {/* Autocomplete dropdown */}
        {recipientsFocused && suggestions.length > 0 && (
          <div className="absolute left-4 top-full mt-1 z-50 w-72 rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-xl py-1 overflow-hidden">
            {suggestions.map((s, idx) => (
              <button
                key={s.email}
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  addRecipient(activeField, { name: s.label, email: s.email });
                }}
                onMouseEnter={() => setHighlightIdx(idx)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 text-left transition-colors cursor-pointer ${
                  idx === highlightIdx ? 'bg-[var(--surface-hover)]' : ''
                }`}
              >
                <span
                  className="w-7 h-7 rounded-full text-xs font-semibold text-white flex items-center justify-center shrink-0"
                  style={{ backgroundColor: s.color }}
                >
                  {s.initial}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-[var(--fg)] truncate">{s.label}</div>
                  <div className="text-xs text-[var(--fg-muted)] truncate">{s.email}</div>
                </div>
                {idx === highlightIdx && (
                  <kbd className="px-1.5 py-0.5 rounded bg-[var(--bg)] border border-[var(--border)] text-[10px] text-[var(--fg-muted)] shrink-0">
                    Tab
                  </kbd>
                )}
              </button>
            ))}
          </div>
        )}
      </div>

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
