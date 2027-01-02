import { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { Eye, Paperclip, Pencil, Send, Trash2, X } from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailAddress, EmailFull } from '../../shared/jmap-types.js';
import type { JmapClient } from '../jmap/client.js';
import { renderMarkdownToEmailHtml, type ComposePayload, type UploadedAttachment } from '../jmap/compose.js';
import { parseRecipientList } from '../utils/contacts.js';
import { clearSavedDraft, loadSavedDraft, saveDraftToStorage } from '../utils/drafts.js';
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
  replaceDraftId?: string;
  draftKey?: string;
  skipRestoreDraft?: boolean;
  hideSubject?: boolean;
  autoFocusBody?: boolean;
  borderless?: boolean;
  fillHeight?: boolean;
  onSend: (payload: ComposePayload) => Promise<void>;
  onCancel: () => void;
  /** Persist a server-side draft on close; returns the draft id. */
  onSaveDraft?: (payload: ComposePayload) => Promise<string>;
  /** Destroy a previously saved server draft (discard / emptied composer). */
  onDiscardDraft?: (draftId: string) => Promise<void>;
  /** Increment to request a save-then-close (the modal's X button). */
  closeSignal?: number;
}

export function computeDraftSig(state: {
  to: readonly EmailAddress[];
  cc: readonly EmailAddress[];
  subject: string;
  body: string;
  attachments: readonly UploadedAttachment[];
}): string {
  return JSON.stringify({
    to: state.to,
    cc: state.cc,
    subject: state.subject.trim(),
    body: state.body,
    attIds: state.attachments.map((a) => a.blobId),
  });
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
  replaceDraftId,
  draftKey,
  skipRestoreDraft = false,
  hideSubject = false,
  autoFocusBody = false,
  borderless = false,
  fillHeight = false,
  onSend,
  onCancel,
  onSaveDraft,
  onDiscardDraft,
  closeSignal = 0,
}: ComposerFormProps) {
  const restoredDraft = useMemo(
    () => (draftKey && !skipRestoreDraft ? loadSavedDraft(draftKey) : null),
    // Only evaluate on mount / key change
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draftKey, skipRestoreDraft],
  );

  const [toList, setToList] = useState<EmailAddress[]>(() => {
    const norm = normalizeInitialRecipients(initialTo, config);
    if (restoredDraft && restoredDraft.to.length > 0 && norm.length === 0) return restoredDraft.to;
    return norm.length > 0 ? norm : (restoredDraft?.to ?? []);
  });
  const [ccList, setCcList] = useState<EmailAddress[]>(() => {
    const norm = normalizeInitialRecipients(initialCc, config);
    return norm.length > 0 ? norm : (restoredDraft?.cc ?? []);
  });
  const [toQuery, setToQuery] = useState('');
  const [ccQuery, setCcQuery] = useState('');
  const [recipientsFocused, setRecipientsFocused] = useState(() => {
    const norm = normalizeInitialRecipients(initialTo, config);
    const hasInitial = norm.length > 0 || (restoredDraft?.to.length ?? 0) > 0;
    return !autoFocusBody && !hasInitial;
  });

  const [subject, setSubject] = useState(() => initialSubject || restoredDraft?.subject || '');
  const [body, setBody] = useState(() => restoredDraft?.body || initialBody);
  const [attachments, setAttachments] = useState<UploadedAttachment[]>(() => initialAttachments ?? []);
  const [serverDraftId, setServerDraftId] = useState<string | undefined>(
    () => replaceDraftId ?? restoredDraft?.serverDraftId ?? undefined,
  );
  const serverDraftIdRef = useRef<string | undefined>(replaceDraftId ?? restoredDraft?.serverDraftId ?? undefined);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [previewMode, setPreviewMode] = useState(false);
  const [previewHtml, setPreviewHtml] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [draftRestoredNotice, setDraftRestoredNotice] = useState(() => Boolean(restoredDraft?.body));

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
    } else if (!hideSubject && !subject) {
      subjectInputRef.current?.focus();
    } else {
      bodyRef.current?.focus();
    }
    // Run only on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounced auto-save draft to localStorage + server Drafts mailbox so both
  // standalone compositions and inline replies appear in Drafts across devices.
  const savingDraftRef = useRef(false);
  const closedViaHandlerRef = useRef(false);
  const initialSigRef = useRef<string | null>(null);
  if (initialSigRef.current === null) {
    initialSigRef.current = computeDraftSig({ to: toList, cc: ccList, subject, body, attachments });
  }
  const lastServerSigRef = useRef<string>(initialSigRef.current);
  const latestDraftStateRef = useRef({
    toList,
    ccList,
    subject,
    body,
    attachments,
    sending: false,
    uploading: false,
    discarded: false,
  });
  latestDraftStateRef.current = {
    toList,
    ccList,
    subject,
    body,
    attachments,
    sending,
    uploading,
    discarded: latestDraftStateRef.current.discarded,
  };

  useEffect(() => {
    if (!draftKey || skipRestoreDraft) return;
    const timer = setTimeout(() => {
      saveDraftToStorage(draftKey, { to: toList, cc: ccList, subject, body, serverDraftId: serverDraftIdRef.current });
    }, 500);
    return () => clearTimeout(timer);
  }, [body, ccList, draftKey, skipRestoreDraft, subject, toList, serverDraftId]);

  useEffect(() => {
    if (!onSaveDraft) return;
    if (sending || uploading || (!body.trim() && attachments.length === 0)) return;
    const sig = computeDraftSig({ to: toList, cc: ccList, subject, body, attachments });
    if (sig === lastServerSigRef.current) return;
    const timer = setTimeout(async () => {
      if (
        savingDraftRef.current ||
        closedViaHandlerRef.current ||
        latestDraftStateRef.current.sending ||
        latestDraftStateRef.current.discarded
      ) {
        return;
      }
      savingDraftRef.current = true;
      try {
        const savedId = await onSaveDraft({
          to: toList,
          cc: ccList,
          subject: subject.trim(),
          markdownBody: body,
          attachments,
          replyToEmail,
          replaceDraftId: serverDraftIdRef.current,
        });
        lastServerSigRef.current = sig;
        if (savedId) {
          serverDraftIdRef.current = savedId;
          setServerDraftId(savedId);
          if (draftKey && !skipRestoreDraft) {
            saveDraftToStorage(draftKey, { to: toList, cc: ccList, subject, body, serverDraftId: savedId });
          }
        }
      } catch {
        // Retry on next edit or close
      } finally {
        savingDraftRef.current = false;
      }
    }, 2000);
    return () => clearTimeout(timer);
  }, [
    attachments,
    body,
    ccList,
    draftKey,
    onSaveDraft,
    replyToEmail,
    sending,
    skipRestoreDraft,
    subject,
    toList,
    uploading,
  ]);

  // Flush any unsaved reply draft to the server Drafts mailbox if the user navigates away.
  useEffect(() => {
    return () => {
      if (!onSaveDraft || closedViaHandlerRef.current) return;
      const st = latestDraftStateRef.current;
      if (st.sending || st.uploading || st.discarded || savingDraftRef.current) return;
      if (!st.body.trim() && st.attachments.length === 0) return;
      const sig = computeDraftSig({
        to: st.toList,
        cc: st.ccList,
        subject: st.subject,
        body: st.body,
        attachments: st.attachments,
      });
      if (sig === lastServerSigRef.current) return;
      void onSaveDraft({
        to: st.toList,
        cc: st.ccList,
        subject: st.subject.trim(),
        markdownBody: st.body,
        attachments: st.attachments,
        replyToEmail,
        replaceDraftId: serverDraftIdRef.current,
      }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Render sanitized Markdown preview on demand
  useEffect(() => {
    if (!previewMode) return;
    let cancelled = false;
    (async () => {
      const rawHtml = await renderMarkdownToEmailHtml(body || '*Nothing to preview*');
      if (cancelled) return;
      const clean = DOMPurify.sanitize(rawHtml, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'meta', 'base'],
      });
      setPreviewHtml(clean);
    })();
    return () => {
      cancelled = true;
    };
  }, [body, previewMode]);

  const hasUnsavedContent = useMemo(() => {
    const hasContent =
      toList.length > 0 ||
      ccList.length > 0 ||
      subject.trim().length > 0 ||
      body.trim().length > 0 ||
      attachments.length > 0;
    if (!hasContent) return false;
    return computeDraftSig({ to: toList, cc: ccList, subject, body, attachments }) !== initialSigRef.current;
  }, [attachments, body, ccList, subject, toList]);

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
        replaceDraftId: serverDraftIdRef.current ?? replaceDraftId,
      });
      if (draftKey) clearSavedDraft(draftKey);
      latestDraftStateRef.current.discarded = true;
      closedViaHandlerRef.current = true;
      onCancel();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send message');
    } finally {
      setSending(false);
    }
  };

  const handleDiscardClick = () => {
    if (hasUnsavedContent && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    if (draftKey) clearSavedDraft(draftKey);
    latestDraftStateRef.current.discarded = true;
    closedViaHandlerRef.current = true;
    const existingDraftId = serverDraftIdRef.current;
    if (existingDraftId && onDiscardDraft) {
      void onDiscardDraft(existingDraftId).catch(() => {});
    }
    onCancel();
  };

  // Close (modal X): flush localStorage immediately (the debounce timer would
  // lose the last <500ms of typing on unmount), then persist/update the
  // server-side Drafts copy before actually closing.
  const handleSaveAndClose = async () => {
    if (uploading) {
      setError('Wait for attachment upload to finish before closing.');
      return;
    }
    if (savingDraftRef.current || sending) return;
    savingDraftRef.current = true;
    try {
      const { to: finalTo, cc: finalCc } = resolvePendingRef.current
        ? resolvePendingRef.current()
        : { to: toList, cc: ccList };
      const isEmpty =
        finalTo.length === 0 && finalCc.length === 0 && !subject.trim() && !body.trim() && attachments.length === 0;
      if (isEmpty) {
        if (draftKey) clearSavedDraft(draftKey);
        latestDraftStateRef.current.discarded = true;
        closedViaHandlerRef.current = true;
        const existingDraftId = serverDraftIdRef.current;
        if (existingDraftId && onDiscardDraft) {
          try {
            await onDiscardDraft(existingDraftId);
          } catch {
            // Nothing left to save; closing anyway.
          }
        }
        onCancel();
        return;
      }
      if (draftKey && !skipRestoreDraft) {
        saveDraftToStorage(draftKey, {
          to: finalTo,
          cc: finalCc,
          subject,
          body,
          serverDraftId: serverDraftIdRef.current,
        });
      }
      const sig = computeDraftSig({ to: finalTo, cc: finalCc, subject, body, attachments });
      if (onSaveDraft && sig !== lastServerSigRef.current) {
        try {
          const savedId = await onSaveDraft({
            to: finalTo,
            cc: finalCc,
            subject: subject.trim(),
            markdownBody: body,
            attachments,
            replyToEmail,
            replaceDraftId: serverDraftIdRef.current,
          });
          lastServerSigRef.current = sig;
          if (savedId) {
            serverDraftIdRef.current = savedId;
            setServerDraftId(savedId);
            if (draftKey && !skipRestoreDraft) {
              saveDraftToStorage(draftKey, { to: finalTo, cc: finalCc, subject, body, serverDraftId: savedId });
            }
          }
        } catch {
          // Local copy is already saved; the server save retries on the next
          // close or send. Closing anyway beats trapping the composer open.
        }
      }
      closedViaHandlerRef.current = true;
      onCancel();
    } finally {
      savingDraftRef.current = false;
    }
  };

  const lastCloseSignalRef = useRef(closeSignal);
  useEffect(() => {
    if (!closeSignal || closeSignal === lastCloseSignalRef.current) return;
    lastCloseSignalRef.current = closeSignal;
    void handleSaveAndClose();
    // handleSaveAndClose reads current state via closure on signal change only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeSignal]);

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

      {/* Message Body or Markdown Preview */}
      <div className={`px-4 py-3 flex flex-col ${fillHeight ? 'flex-1 min-h-0' : ''}`}>
        {previewMode ? (
          <div
            className={`w-full overflow-y-auto text-sm leading-relaxed text-[var(--fg)] [&_pre]:p-3 [&_pre]:rounded-lg [&_pre]:bg-[var(--surface-hover)] [&_pre]:overflow-x-auto [&_code]:font-mono [&_code]:text-xs [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--border)] [&_blockquote]:pl-3 [&_blockquote]:opacity-85 [&_a]:text-[var(--accent)] [&_a]:underline ${
              fillHeight ? 'flex-1 min-h-[160px]' : 'min-h-[120px] max-h-[360px]'
            }`}
            // biome-ignore lint/security/noDangerouslySetInnerHtml: previewHtml is sanitized via DOMPurify above
            dangerouslySetInnerHTML={{ __html: previewHtml }}
          />
        ) : (
          <textarea
            ref={bodyRef}
            value={body}
            onChange={(e) => {
              setBody(e.target.value);
              if (draftRestoredNotice) setDraftRestoredNotice(false);
              if (confirmDiscard) setConfirmDiscard(false);
            }}
            onPaste={handlePaste}
            rows={fillHeight ? undefined : 6}
            placeholder="Write your message… (Markdown supported)"
            className={`w-full bg-transparent text-sm leading-relaxed text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)] ${
              fillHeight ? 'flex-1 min-h-[160px] resize-none' : 'min-h-[120px] resize-y'
            }`}
          />
        )}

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
      <div className="px-4 py-2.5 border-t border-[var(--border)] flex items-center justify-between gap-2 shrink-0">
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
          <button
            type="button"
            onClick={() => setPreviewMode((p) => !p)}
            aria-pressed={previewMode}
            title={previewMode ? 'Back to editing (Markdown)' : 'Preview rendered Markdown'}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
              previewMode
                ? 'bg-[var(--accent-bg)] text-[var(--accent)]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)]'
            }`}
          >
            {previewMode ? <Pencil className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            {previewMode ? 'Edit' : 'Preview'}
          </button>
        </div>

        <div className="flex items-center gap-2">
          {confirmDiscard ? (
            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-[var(--fg-muted)]">Discard draft?</span>
              <button
                type="button"
                onClick={handleDiscardClick}
                className="px-2 py-1 rounded bg-[var(--danger)] text-white font-medium cursor-pointer"
              >
                Discard
              </button>
              <button
                type="button"
                onClick={() => setConfirmDiscard(false)}
                className="px-2 py-1 rounded bg-[var(--surface-hover)] text-[var(--fg)] cursor-pointer"
              >
                Keep
              </button>
            </div>
          ) : (
            <>
              {draftRestoredNotice && (
                <span className="text-[11px] text-[var(--fg-muted)]">Draft restored</span>
              )}
              <span className="text-[11px] text-[var(--fg-subtle)] hidden sm:inline">Ctrl+Enter to send</span>
              <button
                type="button"
                onClick={handleDiscardClick}
                title="Discard"
                className="p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--danger)] hover:bg-[var(--surface-hover)] cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
