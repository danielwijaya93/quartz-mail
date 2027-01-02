import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronUp,
  Copy,
  Download,
  Eye,
  Image as ImageIcon,
  Paperclip,
  Pencil,
  Reply,
  Star,
  Sun,
} from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailBodyPart, EmailFull } from '../../shared/jmap-types.js';
import type { JmapClient } from '../jmap/client.js';
import { stripHtmlToText } from '../jmap/compose.js';
import { useTheme } from '../state/ThemeContext.js';
import { resolveDisplayContact } from '../utils/contacts.js';
import {
  cleanPreviewSnippet,
  formatFileSize,
  formatFullDateTime,
  formatListTime,
  isPreviewableMime,
  linkifyPlainText,
} from '../utils/format.js';
import { splitHtmlQuotes, splitPlainTextQuotes } from '../utils/quotes.js';
import { buildCidMap, prepareEmailIframeDoc } from '../utils/sanitize.js';

interface MessageCardProps {
  email: EmailFull;
  config: ClientConfig;
  client: JmapClient;
  expanded: boolean;
  loadingBody: boolean;
  onToggleExpand: (emailId: string) => void;
  onToggleStar: (emailId: string) => void;
  onReply: (email: EmailFull) => void;
  onEditDraft?: (email: EmailFull) => void;
  onLoadFullBody: (emailId: string) => void;
  onPreviewAttachment: (att: EmailBodyPart) => void;
  onNotify?: (msg: string) => void;
}

type IframeMessageHandler = (data: { type?: unknown; height?: unknown; text?: unknown }) => void;

const iframeHandlers = new WeakMap<Window, IframeMessageHandler>();
let globalListenerCount = 0;

function dispatchIframeMessage(event: MessageEvent): void {
  const source = event.source;
  if (!source || typeof source !== 'object') return;
  const handler = iframeHandlers.get(source as Window);
  if (!handler) return;
  const data = event.data as { type?: unknown; height?: unknown; text?: unknown } | null;
  if (!data) return;
  handler(data);
}

function registerIframeHandler(win: Window, handler: IframeMessageHandler): () => void {
  iframeHandlers.set(win, handler);
  if (globalListenerCount === 0) {
    window.addEventListener('message', dispatchIframeMessage);
  }
  globalListenerCount += 1;
  return () => {
    if (iframeHandlers.get(win) === handler) {
      iframeHandlers.delete(win);
    }
    globalListenerCount = Math.max(0, globalListenerCount - 1);
    if (globalListenerCount === 0) {
      window.removeEventListener('message', dispatchIframeMessage);
    }
  };
}

function renderLinkifiedText(text: string) {
  const segments = linkifyPlainText(text);
  return segments.map((seg, idx) =>
    typeof seg === 'string' ? (
      <span key={idx}>{seg}</span>
    ) : (
      <a
        key={idx}
        href={seg.url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-[var(--accent)] hover:underline break-all"
      >
        {seg.label}
      </a>
    ),
  );
}

export const MessageCard = memo(function MessageCard({
  email,
  config,
  client,
  expanded,
  loadingBody,
  onToggleExpand,
  onToggleStar,
  onReply,
  onEditDraft,
  onLoadFullBody,
  onPreviewAttachment,
  onNotify,
}: MessageCardProps) {
  const [showQuotes, setShowQuotes] = useState(false);
  const [allowRemoteImages, setAllowRemoteImages] = useState(false);
  const [forceLightCard, setForceLightCard] = useState(false);
  const [iframeHeight, setIframeHeight] = useState(28);
  const [copiedMsg, setCopiedMsg] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const { isDark: isDarkTheme } = useTheme();
  const renderDark = isDarkTheme && !forceLightCard;

  const sender = resolveDisplayContact(email.from?.[0], config);
  const isStarred = Boolean(email.keywords['$flagged']);
  const isDraft = Boolean(email.keywords['$draft']);

  const htmlPartId = email.htmlBody?.[0]?.partId ?? null;
  const textPartId = email.textBody?.[0]?.partId ?? null;
  const htmlValue = htmlPartId ? email.bodyValues?.[htmlPartId] : undefined;
  const textValue = textPartId ? email.bodyValues?.[textPartId] : undefined;
  const isTruncated = Boolean(htmlValue?.isTruncated || textValue?.isTruncated);
  const hasBodyParts = Boolean(textPartId || htmlPartId);
  const bodyLoaded = !hasBodyParts || Boolean(textValue || htmlValue);
  const canEditDraft = Boolean(isDraft && onEditDraft && !loadingBody && bodyLoaded);

  // Skip DOMPurify / HTML sanitization / quote splitting entirely when collapsed
  const cidMap = useMemo(() => {
    if (!expanded) return null;
    return buildCidMap(email.attachments, (blobId, name, type) => client.buildDownloadUrl(blobId, name, type));
  }, [client, email.attachments, expanded]);

  const htmlSplit = useMemo(() => {
    if (!expanded || !htmlValue?.value) return null;
    return splitHtmlQuotes(htmlValue.value);
  }, [expanded, htmlValue?.value]);

  const preparedHtml = useMemo(() => {
    if (!expanded || !htmlSplit || !cidMap) return null;
    const combinedHtml = showQuotes && htmlSplit.quoted ? `${htmlSplit.main}${htmlSplit.quoted}` : htmlSplit.main;
    return prepareEmailIframeDoc(combinedHtml, {
      allowRemoteImages,
      cidMap,
      isDarkSurface: renderDark,
    });
  }, [allowRemoteImages, cidMap, expanded, htmlSplit, renderDark, showQuotes]);

  const plainSplit = useMemo(() => {
    if (!expanded || preparedHtml || !textValue?.value) return null;
    return splitPlainTextQuotes(textValue.value);
  }, [expanded, preparedHtml, textValue?.value]);

  // Visible attachments: hide inline cid: images already rendered inside the HTML body
  const visibleAttachments = useMemo(() => {
    const used = preparedHtml?.usedInlineCids;
    return (email.attachments ?? []).filter((att) => {
      if (!att.blobId) return false;
      if (att.cid && used) {
        const cleanCid = att.cid.replace(/^<|>$/g, '').trim().toLowerCase();
        if (used.has(cleanCid)) return false;
      }
      return true;
    });
  }, [email.attachments, preparedHtml?.usedInlineCids]);

  // Auto-resize & code-block copy handler from our hash-pinned iframe script.
  // Dispatched via a single module-level listener + WeakMap<Window, Handler>.
  // useLayoutEffect registers synchronously on commit so an early srcdoc postMessage
  // cannot fire before the handler is attached.
  useLayoutEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !expanded || !preparedHtml) return;

    return registerIframeHandler(win, (data) => {
      if (data.type === 'quartz-mail:height') {
        const h =
          typeof data.height === 'number' && Number.isFinite(data.height) ? Math.ceil(data.height) : 0;
        if (h > 0) setIframeHeight(Math.min(Math.max(h, 24), 20000));
      } else if (data.type === 'quartz-mail:copy' && typeof data.text === 'string') {
        navigator.clipboard
          ?.writeText(data.text)
          .then(() => onNotifyRef.current?.('Code copied'))
          .catch(() => onNotifyRef.current?.('Clipboard unavailable'));
      }
    });
  }, [expanded, preparedHtml]);

  // Drafts edit in place: clicking or activating the expanded body opens the
  // inline composer in the thread once the body has finished loading.
  // Buttons keep their own actions (handler bails); links edit on click.
  const handleDraftBodyClick = (e: React.MouseEvent) => {
    if (!canEditDraft || !onEditDraft) return;
    const target = e.target as HTMLElement;
    if (target.closest('button')) return;
    if (target.closest('a')) e.preventDefault();
    onEditDraft(email);
  };

  const handleDraftBodyKeyDown = (e: React.KeyboardEvent) => {
    if (!canEditDraft || !onEditDraft) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input, textarea, select')) return;
    e.preventDefault();
    onEditDraft(email);
  };

  const handleCopyMessageText = () => {
    const raw = textValue?.value?.trim()
      ? textValue.value
      : htmlValue?.value?.trim()
        ? stripHtmlToText(htmlValue.value)
        : email.preview || '';
    if (!raw) return;
    navigator.clipboard
      ?.writeText(raw)
      .then(() => {
        setCopiedMsg(true);
        onNotify?.('Message copied');
        setTimeout(() => setCopiedMsg(false), 1500);
      })
      .catch(() => onNotify?.('Clipboard unavailable'));
  };

  // --- Collapsed Gmail-style single-line card ---
  if (!expanded) {
    return (
      <div
        onClick={() => onToggleExpand(email.id)}
        className="flex items-center gap-3 px-4 sm:px-5 py-3 border-b border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)] cursor-pointer transition-colors"
      >
        <div
          className="w-8 h-8 rounded-full text-white text-xs font-semibold flex items-center justify-center shrink-0"
          style={{ backgroundColor: sender.color }}
        >
          {sender.initial}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-[var(--fg)] shrink-0">{sender.shorthand}</span>
            {isDraft && (
              <span className="text-[11px] font-semibold text-[var(--danger)] shrink-0">Draft</span>
            )}
            <span className="text-sm text-[var(--fg-muted)] truncate flex-1">{cleanPreviewSnippet(email.preview)}</span>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0 text-xs text-[var(--fg-muted)]">
          {email.hasAttachment && <Paperclip className="w-3.5 h-3.5" />}
          <span className="tabular-nums">{formatListTime(email.receivedAt)}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleStar(email.id);
            }}
            aria-label={isStarred ? 'Unstar' : 'Star'}
            className="p-1 hover:text-amber-500 cursor-pointer"
          >
            <Star className={`w-4 h-4 ${isStarred ? 'fill-amber-400 text-amber-400' : ''}`} />
          </button>
        </div>
      </div>
    );
  }

  // --- Expanded message card ---
  const toLabels = (email.to ?? []).map((a) => resolveDisplayContact(a, config).shorthand).join(', ');
  const ccLabels = (email.cc ?? []).map((a) => resolveDisplayContact(a, config).shorthand).join(', ');

  return (
    <article className="border-b border-[var(--border)] bg-[var(--surface)] px-4 sm:px-5 py-4">
      {/* Message Header — click anywhere on header to collapse */}
      <div
        onClick={() => onToggleExpand(email.id)}
        title="Click to collapse message"
        className="flex items-start gap-3 -mx-2 px-2 py-1 rounded-lg hover:bg-[var(--surface-hover)]/50 cursor-pointer transition-colors"
      >
        <div
          className="w-9 h-9 rounded-full text-white text-sm font-semibold flex items-center justify-center shrink-0"
          style={{ backgroundColor: sender.color }}
        >
          {sender.initial}
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="text-sm font-semibold text-[var(--fg)]">{sender.shorthand}</span>
              {isDraft && (
                <span className="px-1.5 py-0.5 rounded bg-[var(--danger)]/10 text-[var(--danger)] text-[11px] font-semibold">
                  Draft
                </span>
              )}
              <span className="text-xs text-[var(--fg-muted)] truncate hidden sm:inline">&lt;{sender.email}&gt;</span>
            </div>

            <div
              className="flex items-center gap-0.5 sm:gap-1 shrink-0 text-xs text-[var(--fg-muted)]"
              onClick={(e) => e.stopPropagation()}
            >
              <span
                className="mr-1 cursor-pointer hidden sm:inline"
                onClick={() => onToggleExpand(email.id)}
                title={formatFullDateTime(email.receivedAt)}
              >
                {formatFullDateTime(email.receivedAt)}
              </span>
              <span className="mr-1 sm:hidden tabular-nums">{formatListTime(email.receivedAt)}</span>
              <button
                type="button"
                onClick={handleCopyMessageText}
                title="Copy message text"
                aria-label="Copy message text"
                className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] cursor-pointer"
              >
                {copiedMsg ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
              {isDarkTheme && preparedHtml && (
                <button
                  type="button"
                  onClick={() => setForceLightCard((v) => !v)}
                  title={forceLightCard ? 'Match dark theme' : 'View original light background'}
                  className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] cursor-pointer"
                >
                  <Sun className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => onToggleStar(email.id)}
                aria-label={isStarred ? 'Unstar' : 'Star'}
                className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] hover:text-amber-500 cursor-pointer"
              >
                <Star className={`w-4 h-4 ${isStarred ? 'fill-amber-400 text-amber-400' : ''}`} />
              </button>
              {isDraft && onEditDraft && (
                <button
                  type="button"
                  disabled={!canEditDraft}
                  onClick={() => onEditDraft(email)}
                  title={canEditDraft ? 'Edit draft' : 'Loading draft…'}
                  aria-label="Edit draft"
                  className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => onReply(email)}
                title="Reply"
                className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] cursor-pointer"
              >
                <Reply className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => onToggleExpand(email.id)}
                title="Collapse message"
                aria-label="Collapse message"
                className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] cursor-pointer"
              >
                <ChevronUp className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="text-xs text-[var(--fg-muted)] mt-0.5 truncate">
            to {toLabels || 'me'}
            {ccLabels ? ` · cc ${ccLabels}` : ''}
          </div>
        </div>
      </div>

      {/* Remote images blocked notice */}
      {preparedHtml?.hasBlockedRemoteImages && !allowRemoteImages && (
        <div className="mt-3 ml-0 sm:ml-12 flex items-center justify-between gap-3 px-3 py-2 rounded-lg bg-[var(--surface-hover)] text-xs text-[var(--fg-muted)]">
          <span className="flex items-center gap-2">
            <ImageIcon className="w-3.5 h-3.5 shrink-0" />
            Remote images were hidden to protect your privacy.
          </span>
          <button
            type="button"
            onClick={() => setAllowRemoteImages(true)}
            className="text-[var(--accent)] font-medium hover:underline cursor-pointer shrink-0"
          >
            Display images
          </button>
        </div>
      )}

      {/* Body — drafts: click or press Enter/Space to edit inline */}
      <div className="mt-4 ml-0 sm:ml-12">
        <div
          role={canEditDraft ? 'button' : undefined}
          tabIndex={canEditDraft ? 0 : undefined}
          aria-label={canEditDraft ? 'Edit draft' : undefined}
          onClick={canEditDraft ? handleDraftBodyClick : undefined}
          onKeyDown={canEditDraft ? handleDraftBodyKeyDown : undefined}
          title={canEditDraft ? 'Click to edit draft' : undefined}
          className={
            canEditDraft
              ? 'cursor-text rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]'
              : ''
          }
        >
        {loadingBody ? (
          <div className="py-4 text-sm text-[var(--fg-muted)]">Loading message…</div>
        ) : preparedHtml ? (
          <div className={isDarkTheme && forceLightCard ? 'rounded-lg bg-white p-3 border border-[var(--border)]/60' : 'py-0.5'}>
            <iframe
              ref={iframeRef}
              title={`Message from ${sender.shorthand}`}
              sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
              srcDoc={preparedHtml.srcDoc}
              style={{
                width: '100%',
                height: `${iframeHeight}px`,
                border: 0,
                display: 'block',
              }}
            />
            {htmlSplit?.quoted && (
              <button
                type="button"
                onClick={() => setShowQuotes((q) => !q)}
                title={showQuotes ? 'Hide trimmed content' : 'Show trimmed content'}
                className="mt-2 px-2 py-0.5 rounded bg-[var(--surface-hover)] hover:bg-[var(--border)] text-[var(--fg-muted)] text-xs font-bold tracking-widest cursor-pointer"
              >
                •••
              </button>
            )}
          </div>
        ) : plainSplit ? (
          <div className="text-sm leading-relaxed whitespace-pre-wrap break-words text-[var(--fg)]">
            {renderLinkifiedText(plainSplit.main)}
            {plainSplit.quoted && (
              <div className="mt-2">
                <button
                  type="button"
                  onClick={() => setShowQuotes((q) => !q)}
                  title={showQuotes ? 'Hide quoted text' : 'Show quoted text'}
                  className="px-2 py-0.5 rounded bg-[var(--surface-hover)] hover:bg-[var(--border)] text-[var(--fg-muted)] text-xs font-bold tracking-widest cursor-pointer"
                >
                  •••
                </button>
                {showQuotes && (
                  <div className="mt-2 pl-3 border-l-2 border-[var(--border)] text-[var(--fg-muted)]">
                    {renderLinkifiedText(plainSplit.quoted)}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="text-sm text-[var(--fg-muted)] italic">{email.preview || '(empty message)'}</div>
        )}
        </div>

        {isTruncated && (
          <div className="mt-3 text-xs text-[var(--fg-muted)]">
            Message clipped.{' '}
            <button
              type="button"
              onClick={() => onLoadFullBody(email.id)}
              className="text-[var(--accent)] font-medium hover:underline cursor-pointer"
            >
              Load full message
            </button>
          </div>
        )}

        {/* Attachments */}
        {visibleAttachments.length > 0 && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="mt-4 pt-3 border-t border-[var(--border)] flex flex-wrap gap-2"
          >
            {visibleAttachments.map((att, idx) => {
              const name = att.name || `attachment-${idx + 1}`;
              const downloadHref = client.buildDownloadUrl(att.blobId!, name, att.type, true);
              const canPreview = isPreviewableMime(att.type, name);
              return (
                <div
                  key={`${att.blobId}-${idx}`}
                  className="flex items-center gap-2 px-3 py-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] text-xs max-w-xs"
                >
                  <Paperclip className="w-3.5 h-3.5 text-[var(--fg-muted)] shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium truncate text-[var(--fg)]" title={name}>
                      {name}
                    </div>
                    <div className="text-[11px] text-[var(--fg-muted)]">{formatFileSize(att.size)}</div>
                  </div>
                  {canPreview && (
                    <button
                      type="button"
                      onClick={() => onPreviewAttachment(att)}
                      title="Preview"
                      className="p-1 rounded hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <a
                    href={downloadHref}
                    download={name}
                    title="Download"
                    className="p-1 rounded hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)]"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </a>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </article>
  );
});
