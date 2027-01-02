import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Forward,
  Mail,
  Reply,
  ReplyAll,
  Trash2,
  X,
} from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailAddress, EmailBodyPart, EmailFull, Mailbox } from '../../shared/jmap-types.js';
import { isProgressDraft } from '../../shared/progress.js';
import {
  extractWorkflowStatus,
  WORKFLOW_STATUS_META,
} from '../../shared/workflow.js';
import type { JmapClient } from '../jmap/client.js';
import {
  buildDraftInitials,
  buildForwardContent,
  computeReplyRecipients,
  findThreadingParent,
  type ComposePayload,
  type UploadedAttachment,
} from '../jmap/compose.js';
import { getVisibleThreadEmails } from '../utils/drafts.js';
import { getConversationPlaceholder } from '../utils/listState.js';
import { ComposerForm } from './ComposerForm.js';
import { MessageCard } from './MessageCard.js';
import { ProgressDraftCard } from './ProgressDraftCard.js';

interface ThreadViewProps {
  threadId: string;
  currentRole: string | null;
  emails: EmailFull[];
  loading: boolean;
  error?: string | null;
  onRetry?: () => void;
  config: ClientConfig;
  client: JmapClient;
  mailboxes: Mailbox[];
  knownContacts: EmailAddress[];
  expandedIds: Set<string>;
  loadingBodyIds: Set<string>;
  hasPrev: boolean;
  hasNext: boolean;
  hasArchiveMailbox: boolean;
  replyTrigger: number;
  onBack: () => void;
  onPrev: () => void;
  onNext: () => void;
  onArchive: () => void;
  onMoveToInbox: () => void;
  onTrash: () => void;
  onMarkUnread: () => void;
  onToggleExpand: (emailId: string) => void;
  onExpandOrCollapseAll: () => void;
  onToggleStarMessage: (emailId: string) => void;
  onClearWorkflowStatus?: () => void;
  onLoadFullBody: (emailId: string) => void;
  onSend: (payload: ComposePayload) => Promise<void>;
  onSaveDraft?: (payload: ComposePayload) => Promise<string>;
  onDiscardDraft?: (draftId: string) => Promise<void>;
  onPreviewAttachment: (att: EmailBodyPart) => void;
  onNotify: (msg: string) => void;
}

type ReplyMode = 'reply' | 'reply-all' | 'forward';

export function ThreadView({
  threadId,
  currentRole,
  emails,
  loading,
  error = null,
  onRetry,
  config,
  client,
  mailboxes,
  knownContacts,
  expandedIds,
  loadingBodyIds,
  hasPrev,
  hasNext,
  hasArchiveMailbox,
  replyTrigger,
  onBack,
  onPrev,
  onNext,
  onArchive,
  onMoveToInbox,
  onTrash,
  onMarkUnread,
  onToggleExpand,
  onExpandOrCollapseAll,
  onToggleStarMessage,
  onClearWorkflowStatus,
  onLoadFullBody,
  onSend,
  onSaveDraft,
  onDiscardDraft,
  onPreviewAttachment,
  onNotify,
}: ThreadViewProps) {
  const [replyState, setReplyState] = useState<{ mode: ReplyMode; target: EmailFull } | null>(null);
  // Snapshot of the draft being edited inline plus its latest server id
  // (null when none). Kept as an object so the composer survives autosave's
  // server id swap without remounting while hiding only that draft's card.
  const [editingDraft, setEditingDraft] = useState<{ snapshot: EmailFull; activeId: string } | null>(null);
  const [showMiddleCollapsed, setShowMiddleCollapsed] = useState(false);
  // Progress draft ids change on every upsert (card remounts), so the
  // expanded-steps preference lives here, keyed to the viewed thread.
  const [progressExpanded, setProgressExpanded] = useState(false);
  const latestRef = useRef<HTMLDivElement | null>(null);
  const lastReplyTriggerRef = useRef(replyTrigger);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const stableNotify = useCallback((msg: string) => {
    onNotifyRef.current(msg);
  }, []);

  const handleCardReply = useCallback((target: EmailFull) => {
    setEditingDraft(null);
    setReplyState({ mode: 'reply', target });
  }, []);

  const handleCardEditDraft = useCallback((target: EmailFull) => {
    setReplyState(null);
    setEditingDraft({ snapshot: target, activeId: target.id });
  }, []);

  // Reset inline reply & middle collapse when switching threads
  useEffect(() => {
    setReplyState(null);
    setEditingDraft(null);
    setShowMiddleCollapsed(false);
    setProgressExpanded(false);
  }, [threadId]);

  // Auto-scroll to latest expanded message when conversation loads
  useEffect(() => {
    if (!loading && emails.length > 2) {
      latestRef.current?.scrollIntoView({ behavior: 'instant', block: 'nearest' });
    }
  }, [loading, threadId, emails.length]);

  const progressDrafts = emails.filter((e) => isProgressDraft(e));
  const allRegularEmails = emails.filter((e) => !isProgressDraft(e));
  // Hide $draft cards while replying so its autosave draft doesn't render as
  // a duplicate card. When editing an existing draft inline, hide only that
  // draft's card (and its latest autosaved replacement id), leaving any other
  // drafts in the thread visible. Forwarding does not edit any draft.
  const regularEmails = getVisibleThreadEmails(allRegularEmails, {
    hideDrafts: replyState !== null && replyState.mode !== 'forward',
    hideDraftIds: editingDraft ? [editingDraft.snapshot.id, editingDraft.activeId] : undefined,
  });
  const latestNonDraft = [...allRegularEmails].reverse().find((e) => !e.keywords['$draft']);
  const latest = latestNonDraft ?? allRegularEmails[allRegularEmails.length - 1] ?? emails[emails.length - 1];

  // Open inline reply when 'r' shortcut is pressed (only once per replyTrigger increment)
  useEffect(() => {
    if (replyTrigger > 0 && replyTrigger !== lastReplyTriggerRef.current && latest) {
      lastReplyTriggerRef.current = replyTrigger;
      setReplyState({ mode: 'reply', target: latest });
      setEditingDraft(null);
    }
  }, [replyTrigger, latest]);

  const subject = emails[0]?.subject?.trim() || '(no subject)';
  const allExpanded = regularEmails.length > 0 && regularEmails.every((e) => expandedIds.has(e.id));
  const conversationPlaceholder = getConversationPlaceholder({
    loading,
    error,
    hasEmails: emails.length > 0,
  });
  const currentWorkflowStatus = extractWorkflowStatus(emails);

  const canArchive = hasArchiveMailbox && currentRole !== 'archive';
  const canRestoreToInbox = currentRole === 'archive' || currentRole === 'trash';

  // Collect mailbox chips for this thread (excluding live qz-progress drafts so Drafts doesn't appear)
  const threadMailboxNames = mailboxes
    .filter((mb) => regularEmails.some((e) => e.mailboxIds[mb.id]))
    .map((mb) => mb.name);

  const buildReplyInitials = (
    mode: ReplyMode,
    target: EmailFull,
  ): {
    to: EmailAddress[];
    cc: EmailAddress[];
    subject: string;
    body: string;
    attachments: UploadedAttachment[];
    replyToEmail?: EmailFull;
  } => {
    const baseSubject = target.subject?.trim() || '';
    if (mode === 'forward') {
      const fwd = buildForwardContent(target);
      return {
        to: [],
        cc: [],
        subject: fwd.subject,
        body: fwd.body,
        attachments: fwd.attachments,
        replyToEmail: undefined,
      };
    }
    const { to, cc } = computeReplyRecipients(target, config.accountEmail, mode);
    const reSubj = /^re:/i.test(baseSubject) ? baseSubject : `Re: ${baseSubject}`;
    return { to, cc, subject: reSubj, body: '', attachments: [], replyToEmail: target };
  };

  return (
    <div className="flex flex-col h-full bg-[var(--surface)]">
      {/* Sticky action bar */}
      <div className="flex items-center gap-1.5 px-3 sm:px-4 py-2 border-b border-[var(--border)] shrink-0 bg-[var(--surface)]">
        <button
          type="button"
          onClick={onBack}
          title="Back to list (Esc)"
          className="p-2 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>

        <div className="h-4 w-px bg-[var(--border)] mx-1" />

        {canRestoreToInbox && (
          <button
            type="button"
            onClick={onMoveToInbox}
            title="Move to Inbox"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
          >
            <ArchiveRestore className="w-4 h-4" />
            <span className="hidden sm:inline">Move to Inbox</span>
          </button>
        )}
        {canArchive && (
          <button
            type="button"
            onClick={onArchive}
            title="Archive (e)"
            className="p-2 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
          >
            <Archive className="w-4 h-4" />
          </button>
        )}
        <button
          type="button"
          onClick={onTrash}
          title={currentRole === 'trash' ? 'Delete permanently (#)' : 'Delete (#)'}
          className="p-2 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--danger)] cursor-pointer"
        >
          <Trash2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={onMarkUnread}
          title="Mark as unread"
          className="p-2 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
        >
          <Mail className="w-4 h-4" />
        </button>

        <div className="ml-auto flex items-center gap-1">
          {emails.length > 1 && (
            <button
              type="button"
              onClick={onExpandOrCollapseAll}
              title={allExpanded ? 'Collapse all' : 'Expand all'}
              className="p-2 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
            >
              {allExpanded ? <ChevronsDownUp className="w-4 h-4" /> : <ChevronsUpDown className="w-4 h-4" />}
            </button>
          )}
          <button
            type="button"
            disabled={!hasPrev}
            onClick={onPrev}
            title="Newer conversation"
            className="p-2 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] disabled:opacity-30 cursor-pointer"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={!hasNext}
            onClick={onNext}
            title="Older conversation"
            className="p-2 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] disabled:opacity-30 cursor-pointer"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Scrollable conversation body */}
      <div className="flex-1 overflow-y-auto">
        {conversationPlaceholder === 'loading' ? (
          <div className="p-12 text-center text-sm text-[var(--fg-muted)]">Loading conversation…</div>
        ) : conversationPlaceholder === 'error' ? (
          <div role="alert" className="p-12 flex flex-col items-center gap-3 text-center">
            <AlertTriangle className="w-6 h-6 text-[var(--danger)]" aria-hidden="true" />
            <p className="text-sm font-medium text-[var(--fg)]">Couldn’t load this conversation</p>
            <p className="text-sm text-[var(--fg-muted)] max-w-md break-words">{error}</p>
            <div className="flex flex-wrap justify-center gap-2">
              {onRetry && (
                <button type="button" onClick={onRetry} className="px-4 py-2 rounded-lg bg-[var(--accent)] text-white text-sm font-medium cursor-pointer hover:brightness-110">
                  Retry
                </button>
              )}
              <button type="button" onClick={onBack} className="px-4 py-2 rounded-lg border border-[var(--border)] hover:bg-[var(--surface-hover)] text-sm font-medium text-[var(--fg)] cursor-pointer">
                Back to list
              </button>
            </div>
          </div>
        ) : conversationPlaceholder === 'empty' ? (
          <div className="p-12 flex flex-col items-center gap-3 text-center">
            <p className="text-sm text-[var(--fg-muted)]">This conversation has no messages to show.</p>
            <button type="button" onClick={onBack} className="px-4 py-2 rounded-lg border border-[var(--border)] hover:bg-[var(--surface-hover)] text-sm font-medium text-[var(--fg)] cursor-pointer">
              Back to list
            </button>
          </div>
        ) : (
          <div className="max-w-4xl mx-auto pb-16">
            {/* Subject Header + Mailbox chips + Automatic agent status badge */}
            <div className="px-4 sm:px-5 pt-5 pb-3 border-b border-[var(--border)]">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-lg sm:text-xl font-medium text-[var(--fg)]">{subject}</h1>
                {currentWorkflowStatus && (() => {
                  const meta = WORKFLOW_STATUS_META[currentWorkflowStatus];
                  const canDismiss =
                    Boolean(onClearWorkflowStatus) &&
                    (currentWorkflowStatus === 'qz-done' || currentWorkflowStatus === 'qz-error');
                  return (
                    <span
                      title={`Agent status (${meta.keyword})`}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold ${meta.pillClass}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                      {meta.label}
                      {canDismiss && (
                        <button
                          type="button"
                          onClick={onClearWorkflowStatus}
                          title={`Clear ${meta.label} status`}
                          aria-label={`Clear ${meta.label} status`}
                          className="ml-0.5 -mr-1 p-0.5 rounded-full hover:bg-black/10 dark:hover:bg-white/15 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </span>
                  );
                })()}
                {threadMailboxNames.map((name) => (
                  <span
                    key={name}
                    className="px-2 py-0.5 rounded text-xs font-medium bg-[var(--surface-hover)] text-[var(--fg-muted)]"
                  >
                    {name}
                  </span>
                ))}
              </div>
            </div>

            {/* Stacked Messages with Gmail-style middle collapse for long threads */}
            <div>
              {(() => {
                const canFoldMiddle =
                  !showMiddleCollapsed &&
                  regularEmails.length >= 6 &&
                  regularEmails.slice(1, -2).every((e) => !expandedIds.has(e.id));

                const renderCard = (email: EmailFull, isLatest: boolean) => (
                  <div key={email.id} ref={isLatest ? latestRef : undefined}>
                    <MessageCard
                      email={email}
                      config={config}
                      client={client}
                      expanded={expandedIds.has(email.id)}
                      loadingBody={loadingBodyIds.has(email.id)}
                      onToggleExpand={onToggleExpand}
                      onToggleStar={onToggleStarMessage}
                      onReply={handleCardReply}
                      onEditDraft={handleCardEditDraft}
                      onLoadFullBody={onLoadFullBody}
                      onPreviewAttachment={onPreviewAttachment}
                      onNotify={stableNotify}
                    />
                  </div>
                );

                if (!canFoldMiddle) {
                  return regularEmails.map((email, idx) =>
                    renderCard(email, idx === regularEmails.length - 1 && progressDrafts.length === 0),
                  );
                }

                const first = regularEmails[0]!;
                const middleCount = regularEmails.length - 3;
                const tail = regularEmails.slice(-2);

                return (
                  <>
                    {renderCard(first, false)}
                    <button
                      type="button"
                      onClick={() => setShowMiddleCollapsed(true)}
                      className="w-full flex items-center gap-3 px-4 sm:px-5 py-2 border-b border-[var(--border)] bg-[var(--bg)] hover:bg-[var(--surface-hover)] text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] transition-colors cursor-pointer"
                    >
                      <span className="w-8 h-6 rounded-full border border-[var(--border)] bg-[var(--surface)] flex items-center justify-center font-semibold tabular-nums">
                        {middleCount}
                      </span>
                      <span>
                        {middleCount} older {middleCount === 1 ? 'message' : 'messages'} — click to show
                      </span>
                    </button>
                    {tail.map((email, idx) =>
                      renderCard(email, idx === tail.length - 1 && progressDrafts.length === 0),
                    )}
                  </>
                );
              })()}
            </div>

            {/* Live Progress Draft Cards ($draft + qz-progress) updated in real time via JMAP SSE */}
            {progressDrafts.map((draft, idx) => (
              <div key={draft.id} ref={idx === progressDrafts.length - 1 ? latestRef : undefined}>
                <ProgressDraftCard
                  email={draft}
                  config={config}
                  loadingBody={loadingBodyIds.has(draft.id)}
                  expanded={progressExpanded}
                  onToggleExpanded={() => setProgressExpanded((v) => !v)}
                />
              </div>
            ))}

            {/* Bottom Gmail-style Reply / Reply All / Forward actions or Inline Composer */}
            {latest && (
              <div className="px-4 sm:px-5 pt-4">
                {editingDraft ? (
                  (() => {
                    const init = buildDraftInitials(editingDraft.snapshot);
                    return (
                      <ComposerForm
                        key={`edit-draft-${editingDraft.snapshot.id}`}
                        config={config}
                        client={client}
                        knownContacts={knownContacts}
                        initialTo={init.to}
                        initialCc={init.cc}
                        initialSubject={init.subject}
                        initialBody={init.body}
                        initialAttachments={init.attachments}
                        replyToEmail={findThreadingParent(editingDraft.snapshot, allRegularEmails)}
                        replaceDraftId={editingDraft.snapshot.id}
                        draftKey={`draft-${editingDraft.snapshot.id}`}
                        skipRestoreDraft
                        autoFocusBody
                        onSend={onSend}
                        onSaveDraft={
                          onSaveDraft
                            ? async (payload) => {
                                const savedId = await onSaveDraft(payload);
                                if (savedId) {
                                  setEditingDraft((prev) => (prev ? { ...prev, activeId: savedId } : null));
                                }
                                return savedId;
                              }
                            : undefined
                        }
                        onDiscardDraft={onDiscardDraft}
                        onCancel={() => setEditingDraft(null)}
                      />
                    );
                  })()
                ) : replyState ? (
                  (() => {
                    const init = buildReplyInitials(replyState.mode, replyState.target);
                    return (
                      <ComposerForm
                        key={`${replyState.mode}-${replyState.target.id}`}
                        config={config}
                        client={client}
                        knownContacts={knownContacts}
                        initialTo={init.to}
                        initialCc={init.cc}
                        initialSubject={init.subject}
                        initialBody={init.body}
                        initialAttachments={init.attachments}
                        replyToEmail={init.replyToEmail}
                        draftKey={replyState.mode === 'forward' ? `fwd-${threadId}` : threadId}
                        skipRestoreDraft={replyState.mode === 'forward'}
                        hideSubject={replyState.mode !== 'forward'}
                        autoFocusBody={replyState.mode !== 'forward'}
                        onSend={onSend}
                        onSaveDraft={onSaveDraft}
                        onDiscardDraft={onDiscardDraft}
                        onCancel={() => setReplyState(null)}
                      />
                    );
                  })()
                ) : (
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => setReplyState({ mode: 'reply', target: latest })}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-[var(--border)] hover:bg-[var(--surface-hover)] text-sm font-medium text-[var(--fg)] transition-colors cursor-pointer"
                    >
                      <Reply className="w-4 h-4" />
                      Reply
                    </button>
                    <button
                      type="button"
                      onClick={() => setReplyState({ mode: 'reply-all', target: latest })}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-[var(--border)] hover:bg-[var(--surface-hover)] text-sm font-medium text-[var(--fg)] transition-colors cursor-pointer"
                    >
                      <ReplyAll className="w-4 h-4" />
                      Reply all
                    </button>
                    <button
                      type="button"
                      onClick={() => setReplyState({ mode: 'forward', target: latest })}
                      className="inline-flex items-center gap-2 px-4 py-2 rounded-full border border-[var(--border)] hover:bg-[var(--surface-hover)] text-sm font-medium text-[var(--fg)] transition-colors cursor-pointer"
                    >
                      <Forward className="w-4 h-4" />
                      Forward
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
