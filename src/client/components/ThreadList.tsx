import { memo, useCallback, useRef } from 'react';
import {
  Archive,
  ArchiveRestore,
  Mail,
  MailOpen,
  Paperclip,
  RefreshCw,
  Star,
  Trash2,
} from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { ThreadSummary } from '../../shared/jmap-types.js';
import { WORKFLOW_STATUS_META } from '../../shared/workflow.js';
import { resolveDisplayContact } from '../utils/contacts.js';
import { cleanPreviewSnippet, formatListTime } from '../utils/format.js';
import { getListPlaceholder } from '../utils/listState.js';

interface ThreadRowProps {
  thread: ThreadSummary;
  idx: number;
  config: ClientConfig;
  isSelected: boolean;
  isFocused: boolean;
  canArchive: boolean;
  canRestoreToInbox: boolean;
  onToggleOne: (id: string) => void;
  onFocusAndOpen: (idx: number, threadId: string) => void;
  onToggleStar: (threadId: string) => void;
  onArchive: (threadIds: string[]) => void;
  onMoveToInbox: (threadIds: string[]) => void;
  onTrash: (threadIds: string[]) => void;
  onMarkRead: (threadIds: string[], markRead: boolean) => void;
}

const ThreadRow = memo(function ThreadRow({
  thread,
  idx,
  config,
  isSelected,
  isFocused,
  canArchive,
  canRestoreToInbox,
  onToggleOne,
  onFocusAndOpen,
  onToggleStar,
  onArchive,
  onMoveToInbox,
  onTrash,
  onMarkRead,
}: ThreadRowProps) {
  const participantLabels = thread.participants
    .map((p) => resolveDisplayContact(p, config).shorthand)
    .slice(0, 3);
  const participantStr = participantLabels.length > 0 ? participantLabels.join(', ') : '(unknown)';
  const workflowMeta = thread.workflowStatus ? WORKFLOW_STATUS_META[thread.workflowStatus] : null;
  const snippet = thread.preview ? cleanPreviewSnippet(thread.preview) : '';

  const rowBg = isSelected
    ? 'bg-[var(--surface-active)]'
    : thread.isUnread
      ? 'bg-[var(--surface-unread)]'
      : 'bg-[var(--surface-read)]';

  return (
    <div
      role="row"
      style={{ contentVisibility: 'auto', containIntrinsicSize: '40px' }}
      onClick={() => onFocusAndOpen(idx, thread.threadId)}
      className={`group cursor-pointer transition-colors ${rowBg} hover:bg-[var(--surface-hover)] ${
        isFocused ? 'ring-1 ring-inset ring-[var(--accent)]/50' : ''
      }`}
    >
      {/* Desktop single-row layout (md+) */}
      <div className="hidden md:flex items-center gap-3 h-10 px-4">
        <input
          type="checkbox"
          checked={isSelected}
          onClick={(e) => e.stopPropagation()}
          onChange={() => onToggleOne(thread.threadId)}
          aria-label={`Select ${thread.subject}`}
          className="w-4 h-4 rounded accent-[var(--accent)] shrink-0 cursor-pointer"
        />

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggleStar(thread.threadId);
          }}
          aria-label={thread.isStarred ? 'Unstar' : 'Star'}
          className="p-0.5 text-[var(--fg-subtle)] hover:text-amber-500 shrink-0 cursor-pointer"
        >
          <Star className={`w-4 h-4 ${thread.isStarred ? 'fill-amber-400 text-amber-400' : ''}`} />
        </button>

        {/* Participants + thread count */}
        <div className="w-44 shrink-0 flex items-center gap-1.5 min-w-0">
          <span
            className={`truncate text-sm ${
              thread.isUnread ? 'font-semibold text-[var(--fg)]' : 'text-[var(--fg)]'
            }`}
          >
            {participantStr}
          </span>
          {thread.visibleEmailCount > 1 && (
            <span className="text-xs text-[var(--fg-muted)] shrink-0 tabular-nums">
              {thread.visibleEmailCount}
            </span>
          )}
        </div>

        {/* Subject — 1-line body snippet + Workflow badges */}
        <div className="flex-1 min-w-0 flex items-center gap-1.5 text-sm">
          {workflowMeta ? (
            <span
              title={`JMAP keyword: ${workflowMeta.keyword}`}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${workflowMeta.pillClass}`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${workflowMeta.dotClass}`} />
              {workflowMeta.label}
            </span>
          ) : (
            thread.hasProgressDraft && (
              <span
                title="Live agent progress draft ($draft + qz-progress)"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/30 text-[10px] font-semibold shrink-0"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                Live
              </span>
            )
          )}
          <span
            className={`truncate max-w-[45%] shrink-0 ${
              thread.isUnread ? 'font-semibold text-[var(--fg)]' : 'font-normal text-[var(--fg)]'
            }`}
          >
            {thread.subject}
          </span>
          {snippet && (
            <span className="truncate text-[var(--fg-muted)] font-normal">— {snippet}</span>
          )}
        </div>

        {/* Right meta / hover quick actions */}
        <div className="shrink-0 h-7 flex items-center gap-2">
          {thread.hasAttachment && (
            <Paperclip className="w-3.5 h-3.5 text-[var(--fg-muted)] group-hover:hidden" />
          )}

          <span
            className={`text-xs tabular-nums group-hover:hidden ${
              thread.isUnread ? 'font-semibold text-[var(--fg)]' : 'text-[var(--fg-muted)]'
            }`}
          >
            {formatListTime(thread.receivedAt)}
          </span>

          <div className="hidden group-hover:flex items-center gap-1">
            {canRestoreToInbox && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onMoveToInbox([thread.threadId]);
                }}
                title="Move to Inbox"
                className="p-1.5 rounded-md hover:bg-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
              >
                <ArchiveRestore className="w-3.5 h-3.5" />
              </button>
            )}
            {canArchive && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onArchive([thread.threadId]);
                }}
                title="Archive (e)"
                className="p-1.5 rounded-md hover:bg-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
              >
                <Archive className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onTrash([thread.threadId]);
              }}
              title="Delete (#)"
              className="p-1.5 rounded-md hover:bg-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--danger)] cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onMarkRead([thread.threadId], thread.isUnread);
              }}
              title={thread.isUnread ? 'Mark as read' : 'Mark as unread'}
              className="p-1.5 rounded-md hover:bg-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
            >
              {thread.isUnread ? <MailOpen className="w-3.5 h-3.5" /> : <Mail className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>
      </div>

      {/* Mobile 2-line stacked card layout (< md) */}
      <div className="flex md:hidden items-start gap-2.5 px-3.5 py-3">
        <input
          type="checkbox"
          checked={isSelected}
          onClick={(e) => e.stopPropagation()}
          onChange={() => onToggleOne(thread.threadId)}
          aria-label={`Select ${thread.subject}`}
          className="mt-1 w-4 h-4 rounded accent-[var(--accent)] shrink-0 cursor-pointer"
        />

        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className={`truncate text-sm ${
                  thread.isUnread ? 'font-semibold text-[var(--fg)]' : 'text-[var(--fg)]'
                }`}
              >
                {participantStr}
              </span>
              {thread.visibleEmailCount > 1 && (
                <span className="text-xs text-[var(--fg-muted)] shrink-0 tabular-nums">
                  {thread.visibleEmailCount}
                </span>
              )}
              {workflowMeta && (
                <span
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${workflowMeta.pillClass}`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${workflowMeta.dotClass}`} />
                  {workflowMeta.shortLabel}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {thread.hasAttachment && <Paperclip className="w-3.5 h-3.5 text-[var(--fg-muted)]" />}
              <span
                className={`text-xs tabular-nums ${
                  thread.isUnread ? 'font-semibold text-[var(--fg)]' : 'text-[var(--fg-muted)]'
                }`}
              >
                {formatListTime(thread.receivedAt)}
              </span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 mt-0.5">
            <div className="min-w-0 flex-1">
              <div
                className={`truncate text-sm ${
                  thread.isUnread ? 'font-semibold text-[var(--fg)]' : 'text-[var(--fg)]'
                }`}
              >
                {thread.subject}
              </div>
              {snippet && <div className="truncate text-xs text-[var(--fg-muted)] mt-0.5">{snippet}</div>}
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleStar(thread.threadId);
              }}
              aria-label={thread.isStarred ? 'Unstar' : 'Star'}
              className="p-2 -mr-1.5 text-[var(--fg-subtle)] hover:text-amber-500 shrink-0 cursor-pointer"
            >
              <Star className={`w-4 h-4 ${thread.isStarred ? 'fill-amber-400 text-amber-400' : ''}`} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

interface ThreadListProps {
  title: string;
  currentRole: string | null;
  searchQuery: string;
  threads: ThreadSummary[];
  total: number;
  loading: boolean;
  loadingMore: boolean;
  error?: string | null;
  loadMoreError?: string | null;
  config: ClientConfig;
  selectedIds: Set<string>;
  focusedIndex: number;
  onlyUnread: boolean;
  onlyAttachments: boolean;
  hasArchiveMailbox: boolean;
  onSelectChange: (next: Set<string>) => void;
  onFocusIndex: (idx: number) => void;
  onOpenThread: (threadId: string) => void;
  onToggleStar: (threadId: string) => void;
  onArchive: (threadIds: string[]) => void;
  onMoveToInbox: (threadIds: string[]) => void;
  onTrash: (threadIds: string[]) => void;
  onMarkRead: (threadIds: string[], markRead: boolean) => void;
  onToggleUnreadFilter: () => void;
  onToggleAttachmentsFilter: () => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  onClearSearch?: () => void;
  onClearFilters?: () => void;
}

export function ThreadList({
  title,
  currentRole,
  searchQuery,
  threads,
  total,
  loading,
  loadingMore,
  error = null,
  loadMoreError = null,
  config,
  selectedIds,
  focusedIndex,
  onlyUnread,
  onlyAttachments,
  hasArchiveMailbox,
  onSelectChange,
  onFocusIndex,
  onOpenThread,
  onToggleStar,
  onArchive,
  onMoveToInbox,
  onTrash,
  onMarkRead,
  onToggleUnreadFilter,
  onToggleAttachmentsFilter,
  onRefresh,
  onLoadMore,
  onClearSearch,
  onClearFilters,
}: ThreadListProps) {
  const placeholder = getListPlaceholder({
    loading,
    error,
    hasThreads: threads.length > 0,
    searchQuery,
    onlyUnread,
    onlyAttachments,
  });
  const allSelected = threads.length > 0 && selectedIds.size === threads.length;
  const selectedList = [...selectedIds];
  const canArchive = hasArchiveMailbox && currentRole !== 'archive';
  const canRestoreToInbox = currentRole === 'archive' || currentRole === 'trash';
  const remaining = Math.max(0, total - threads.length);

  const toggleAll = () => {
    if (allSelected) {
      onSelectChange(new Set());
    } else {
      onSelectChange(new Set(threads.map((t) => t.threadId)));
    }
  };

  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const onSelectChangeRef = useRef(onSelectChange);
  onSelectChangeRef.current = onSelectChange;

  const toggleOne = useCallback((id: string) => {
    const next = new Set(selectedIdsRef.current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selectedIdsRef.current = next;
    onSelectChangeRef.current(next);
  }, []);

  const handleFocusAndOpen = useCallback(
    (idx: number, threadId: string) => {
      onFocusIndex(idx);
      onOpenThread(threadId);
    },
    [onFocusIndex, onOpenThread],
  );

  const secondaryBtn =
    'px-3 py-1.5 rounded-full border border-[var(--border)] hover:bg-[var(--surface-hover)] text-xs font-medium text-[var(--fg)] cursor-pointer transition-colors';
  const primaryBtn =
    'px-3 py-1.5 rounded-full bg-[var(--accent)] hover:brightness-110 text-xs font-medium text-white cursor-pointer transition-colors';

  const placeholderNode =
    placeholder === 'loading' ? (
      <div className="p-12 text-center text-sm text-[var(--fg-muted)]">Loading conversations…</div>
    ) : placeholder === 'error' ? (
      <div role="alert" className="p-12 flex flex-col items-center gap-3 text-center">
        <p className="text-sm font-medium text-[var(--fg)]">Couldn’t load conversations</p>
        <p className="text-sm text-[var(--fg-muted)] max-w-md break-words">{error}</p>
        <button type="button" onClick={onRefresh} className={primaryBtn}>
          Retry
        </button>
      </div>
    ) : placeholder === 'search' || placeholder === 'search-filtered' ? (
      <div className="p-12 flex flex-col items-center gap-3 text-center">
        <p className="text-sm text-[var(--fg-muted)]">
          No conversations matching “{searchQuery.trim()}”.
          {placeholder === 'search-filtered' ? ' Filters may also be hiding results.' : ' Try different words.'}
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          {onClearSearch && (
            <button type="button" onClick={onClearSearch} className={primaryBtn}>
              Clear search
            </button>
          )}
          {placeholder === 'search-filtered' && onClearFilters && (
            <button type="button" onClick={onClearFilters} className={secondaryBtn}>
              Clear filters
            </button>
          )}
        </div>
      </div>
    ) : placeholder === 'filtered' ? (
      <div className="p-12 flex flex-col items-center gap-3 text-center">
        <p className="text-sm text-[var(--fg-muted)]">
          No conversations match the active filters
          {onlyUnread && onlyAttachments ? ' (Unread + Attachments)' : onlyUnread ? ' (Unread)' : ' (Attachments)'}.
        </p>
        {onClearFilters && (
          <button type="button" onClick={onClearFilters} className={primaryBtn}>
            Clear filters
          </button>
        )}
      </div>
    ) : placeholder === 'empty' ? (
      <div className="p-12 flex flex-col items-center gap-3 text-center">
        <p className="text-sm text-[var(--fg-muted)]">
          {currentRole === 'inbox'
            ? 'You’re all caught up. New mail will appear here.'
            : currentRole === 'trash'
              ? 'Trash is empty.'
              : currentRole === 'drafts'
                ? 'No drafts saved yet.'
                : currentRole === 'sent'
                  ? 'Nothing sent yet.'
                  : 'No conversations here.'}
        </p>
        <button type="button" onClick={onRefresh} className={secondaryBtn}>
          Refresh
        </button>
      </div>
    ) : null;

  return (
    <div className="flex flex-col h-full bg-[var(--surface)]">
      {/* Toolbar */}
      <div className="flex items-center gap-2 px-3.5 sm:px-4 py-2 border-b border-[var(--border)] shrink-0 overflow-x-auto">
        <input
          type="checkbox"
          checked={allSelected}
          onChange={toggleAll}
          aria-label="Select all conversations"
          className="w-4 h-4 rounded accent-[var(--accent)] cursor-pointer shrink-0"
        />

        {selectedList.length > 0 ? (
          <div className="flex items-center gap-1 ml-1">
            {canRestoreToInbox && (
              <button
                type="button"
                onClick={() => onMoveToInbox(selectedList)}
                title="Move to Inbox"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-[var(--surface-hover)] text-xs font-medium text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
              >
                <ArchiveRestore className="w-4 h-4" />
                <span className="hidden sm:inline">Move to Inbox</span>
              </button>
            )}
            {canArchive && (
              <button
                type="button"
                onClick={() => onArchive(selectedList)}
                title="Archive (e)"
                className="p-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
              >
                <Archive className="w-4 h-4" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onTrash(selectedList)}
              title={currentRole === 'trash' ? 'Delete permanently (#)' : 'Delete (#)'}
              className="p-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--danger)] cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => onMarkRead(selectedList, true)}
              title="Mark as read"
              className="p-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
            >
              <MailOpen className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => onMarkRead(selectedList, false)}
              title="Mark as unread"
              className="p-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
            >
              <Mail className="w-4 h-4" />
            </button>
            <span className="text-xs text-[var(--fg-muted)] ml-2 shrink-0">{selectedList.length} selected</span>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={onRefresh}
              title="Refresh"
              className="p-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer shrink-0"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>

            <span className="text-sm font-semibold ml-1 mr-2 truncate max-w-[140px] sm:max-w-none shrink-0">
              {searchQuery.trim() ? `Search: "${searchQuery.trim()}"` : title}
            </span>

            <button
              type="button"
              onClick={onToggleUnreadFilter}
              className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors cursor-pointer shrink-0 ${
                onlyUnread
                  ? 'bg-[var(--accent-bg)] border-[var(--accent)] text-[var(--accent)]'
                  : 'border-[var(--border)] text-[var(--fg-muted)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              Unread
            </button>
            <button
              type="button"
              onClick={onToggleAttachmentsFilter}
              className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors cursor-pointer flex items-center gap-1 shrink-0 ${
                onlyAttachments
                  ? 'bg-[var(--accent-bg)] border-[var(--accent)] text-[var(--accent)]'
                  : 'border-[var(--border)] text-[var(--fg-muted)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              <Paperclip className="w-3 h-3" />
              <span className="hidden sm:inline">Attachments</span>
            </button>
          </>
        )}

        <div className="ml-auto text-xs text-[var(--fg-muted)] tabular-nums shrink-0 pl-2">
          {threads.length > 0 ? `1–${threads.length} of ${total}` : '0 conversations'}
        </div>
      </div>

      {error && threads.length > 0 && (
        <div role="alert" className="px-4 py-2 flex items-center gap-3 border-b border-[var(--border)] bg-[var(--surface)] text-xs text-[var(--fg-muted)]">
          <span className="flex-1 min-w-0 truncate">Couldn’t refresh — showing last loaded conversations.</span>
          <button type="button" onClick={onRefresh} className={`${primaryBtn} shrink-0`}>
            Retry
          </button>
        </div>
      )}

      {/* Thread rows */}
      <div className="flex-1 overflow-y-auto divide-y divide-[var(--border)]">
        {placeholderNode ?? (
          <>
            {threads.map((thread, idx) => (
              <ThreadRow
                key={thread.threadId}
                thread={thread}
                idx={idx}
                config={config}
                isSelected={selectedIds.has(thread.threadId)}
                isFocused={idx === focusedIndex}
                canArchive={canArchive}
                canRestoreToInbox={canRestoreToInbox}
                onToggleOne={toggleOne}
                onFocusAndOpen={handleFocusAndOpen}
                onToggleStar={onToggleStar}
                onArchive={onArchive}
                onMoveToInbox={onMoveToInbox}
                onTrash={onTrash}
                onMarkRead={onMarkRead}
              />
            ))}
            {loadMoreError && (
              <div role="alert" className="py-3 px-4 flex flex-col items-center gap-2 bg-[var(--surface)] text-center">
                <span className="text-xs text-[var(--danger)] break-words max-w-md">{loadMoreError}</span>
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                  className="px-3 py-1.5 rounded-full border border-[var(--border)] hover:bg-[var(--surface-hover)] text-xs font-medium text-[var(--fg)] disabled:opacity-50 cursor-pointer transition-colors"
                >
                  Retry loading more
                </button>
              </div>
            )}
            {remaining > 0 && (
              <div className="py-4 flex justify-center bg-[var(--surface)]">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                  className="px-4 py-1.5 rounded-full border border-[var(--border)] hover:bg-[var(--surface-hover)] text-xs font-medium text-[var(--fg)] disabled:opacity-50 cursor-pointer transition-colors"
                >
                  {loadingMore ? 'Loading more…' : `Load more (${remaining} remaining)`}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
