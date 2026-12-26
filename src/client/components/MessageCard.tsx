import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronUp, Download, Eye, Image as ImageIcon, Paperclip, Reply, Star, Sun } from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailBodyPart, EmailFull } from '../../shared/jmap-types.js';
import type { JmapClient } from '../jmap/client.js';
import { resolveDisplayContact } from '../utils/contacts.js';
import {
  cleanPreviewSnippet,
  formatFileSize,
  formatFullDateTime,
  formatListTime,
  isPreviewableMime,
} from '../utils/format.js';
import { splitHtmlQuotes, splitPlainTextQuotes } from '../utils/quotes.js';
import { buildCidMap, prepareEmailIframeDoc } from '../utils/sanitize.js';

function useIsDarkTheme(): boolean {
  const compute = () => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content;
    if (meta === 'dark') return true;
    if (meta === 'light') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  };
  const [dark, setDark] = useState(compute);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setDark(compute());
    mq.addEventListener('change', sync);
    const meta = document.querySelector('meta[name="color-scheme"]');
    const obs = meta ? new MutationObserver(sync) : null;
    if (meta && obs) obs.observe(meta, { attributes: true, attributeFilter: ['content'] });
    return () => {
      mq.removeEventListener('change', sync);
      obs?.disconnect();
    };
  }, []);
  return dark;
}

interface MessageCardProps {
  email: EmailFull;
  config: ClientConfig;
  client: JmapClient;
  expanded: boolean;
  loadingBody: boolean;
  onToggleExpand: () => void;
  onToggleStar: () => void;
  onReply: (email: EmailFull) => void;
  onLoadFullBody: () => void;
  onPreviewAttachment: (att: EmailBodyPart) => void;
}

export function MessageCard({
  email,
  config,
  client,
  expanded,
  loadingBody,
  onToggleExpand,
  onToggleStar,
  onReply,
  onLoadFullBody,
  onPreviewAttachment,
}: MessageCardProps) {
  const [showQuotes, setShowQuotes] = useState(false);
  const [allowRemoteImages, setAllowRemoteImages] = useState(false);
  const [forceLightCard, setForceLightCard] = useState(false);
  const [iframeHeight, setIframeHeight] = useState(28);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const isDarkTheme = useIsDarkTheme();
  const renderDark = isDarkTheme && !forceLightCard;

  const sender = resolveDisplayContact(email.from?.[0], config);
  const isStarred = Boolean(email.keywords['$flagged']);

  const htmlPartId = email.htmlBody?.[0]?.partId ?? null;
  const textPartId = email.textBody?.[0]?.partId ?? null;
  const htmlValue = htmlPartId ? email.bodyValues?.[htmlPartId] : undefined;
  const textValue = textPartId ? email.bodyValues?.[textPartId] : undefined;
  const isTruncated = Boolean(htmlValue?.isTruncated || textValue?.isTruncated);

  const cidMap = useMemo(
    () => buildCidMap(email.attachments, (blobId, name, type) => client.buildDownloadUrl(blobId, name, type)),
    [client, email.attachments],
  );

  const htmlSplit = useMemo(() => {
    if (!htmlValue?.value) return null;
    return splitHtmlQuotes(htmlValue.value);
  }, [htmlValue?.value]);

  const preparedHtml = useMemo(() => {
    if (!htmlSplit) return null;
    const combinedHtml = showQuotes && htmlSplit.quoted ? `${htmlSplit.main}${htmlSplit.quoted}` : htmlSplit.main;
    return prepareEmailIframeDoc(combinedHtml, {
      allowRemoteImages,
      cidMap,
      isDarkSurface: renderDark,
    });
  }, [allowRemoteImages, cidMap, htmlSplit, renderDark, showQuotes]);

  const plainSplit = useMemo(() => {
    if (preparedHtml || !textValue?.value) return null;
    return splitPlainTextQuotes(textValue.value);
  }, [preparedHtml, textValue?.value]);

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

  // Auto-resize the sandboxed (opaque-origin) iframe from its hash-pinned
  // height-reporter script. Validate the sender window strictly: only
  // messages actually posted by *this* iframe are accepted.
  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !expanded || !preparedHtml) return;

    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data as { type?: unknown; height?: unknown } | null;
      if (!data || data.type !== 'quartz-mail:height') return;
      const h =
        typeof data.height === 'number' && Number.isFinite(data.height) ? Math.ceil(data.height) : 0;
      if (h > 0) setIframeHeight(Math.min(Math.max(h, 24), 20000));
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [expanded, preparedHtml]);

  // --- Collapsed Gmail-style single-line card ---
  if (!expanded) {
    return (
      <div
        onClick={onToggleExpand}
        className="flex items-center gap-3 px-5 py-3 border-b border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-hover)] cursor-pointer transition-colors"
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
              onToggleStar();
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
    <article className="border-b border-[var(--border)] bg-[var(--surface)] px-5 py-4">
      {/* Message Header — click anywhere on header to collapse */}
      <div
        onClick={onToggleExpand}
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
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="text-sm font-semibold text-[var(--fg)]">{sender.shorthand}</span>
              <span className="text-xs text-[var(--fg-muted)] truncate">&lt;{sender.email}&gt;</span>
            </div>

            <div
              className="flex items-center gap-1 shrink-0 text-xs text-[var(--fg-muted)]"
              onClick={(e) => e.stopPropagation()}
            >
              <span
                className="mr-1 cursor-pointer"
                onClick={onToggleExpand}
                title={formatFullDateTime(email.receivedAt)}
              >
                {formatFullDateTime(email.receivedAt)}
              </span>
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
                onClick={onToggleStar}
                aria-label={isStarred ? 'Unstar' : 'Star'}
                className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] hover:text-amber-500 cursor-pointer"
              >
                <Star className={`w-4 h-4 ${isStarred ? 'fill-amber-400 text-amber-400' : ''}`} />
              </button>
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
                onClick={onToggleExpand}
                title="Collapse message"
                aria-label="Collapse message"
                className="p-1.5 rounded-md hover:bg-[var(--surface-hover)] hover:text-[var(--fg)] cursor-pointer"
              >
                <ChevronUp className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="text-xs text-[var(--fg-muted)] mt-0.5">
            to {toLabels || 'me'}
            {ccLabels ? ` · cc ${ccLabels}` : ''}
          </div>
        </div>
      </div>

      {/* Remote images blocked notice */}
      {preparedHtml?.hasBlockedRemoteImages && !allowRemoteImages && (
        <div className="mt-3 ml-12 flex items-center justify-between gap-3 px-3 py-2 rounded-lg bg-[var(--surface-hover)] text-xs text-[var(--fg-muted)]">
          <span className="flex items-center gap-2">
            <ImageIcon className="w-3.5 h-3.5" />
            Remote images were hidden to protect your privacy.
          </span>
          <button
            type="button"
            onClick={() => setAllowRemoteImages(true)}
            className="text-[var(--accent)] font-medium hover:underline cursor-pointer"
          >
            Display images
          </button>
        </div>
      )}

      {/* Body */}
      <div className="mt-4 ml-12">
        {loadingBody ? (
          <div className="py-4 text-sm text-[var(--fg-muted)]">Loading message…</div>
        ) : preparedHtml ? (
          <div className={isDarkTheme && forceLightCard ? 'rounded-lg bg-white p-3 border border-[var(--border)]/60' : 'py-0.5'}>
            <iframe
              ref={iframeRef}
              title={`Message from ${sender.shorthand}`}
              sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
              srcDoc={preparedHtml.srcDoc}
              style={{ width: '100%', height: `${iframeHeight}px`, border: 0, display: 'block' }}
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
            {plainSplit.main}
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
                    {plainSplit.quoted}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="text-sm text-[var(--fg-muted)] italic">{email.preview || '(empty message)'}</div>
        )}

        {isTruncated && (
          <div className="mt-3 text-xs text-[var(--fg-muted)]">
            Message clipped.{' '}
            <button
              type="button"
              onClick={onLoadFullBody}
              className="text-[var(--accent)] font-medium hover:underline cursor-pointer"
            >
              Load full message
            </button>
          </div>
        )}

        {/* Attachments */}
        {visibleAttachments.length > 0 && (
          <div className="mt-4 pt-3 border-t border-[var(--border)] flex flex-wrap gap-2">
            {visibleAttachments.map((att, idx) => {
              const name = att.name || `attachment-${idx + 1}`;
              const downloadHref = client.buildDownloadUrl(att.blobId!, name, att.type, true);
              const canPreview = isPreviewableMime(att.type);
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
}
