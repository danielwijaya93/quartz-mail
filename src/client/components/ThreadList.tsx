import { memo, useCallback } from 'react';
import {
  Archive,
  Mail,
  MailOpen,
  Paperclip,
  RefreshCw,
  Star,
  Trash2,
} from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { ThreadSummary } from '../../shared/jmap-types.js';
import { resolveDisplayContact } from '../utils/contacts.js';
import { cleanPreviewSnippet, formatListTime } from '../utils/format.js';

interface ThreadRowProps {
  thread: ThreadSummary;
  idx: number;
  config: ClientConfig;
  isSelected: boolean;
  isFocused: boolean;
  hasArchiveMailbox: boolean;
  onToggleOne: (id: string) => void;
  onFocusAndOpen: (idx: number, threadId: string) => void;
  onToggleStar: (threadId: string) => void;
  onArchive: (threadIds: string[]) => void;
  onTrash: (threadIds: string[]) => void;
  onMarkRead: (threadIds: string[], markRead: boolean) => void;
}

const ThreadRow = memo(function ThreadRow({
  thread,
  idx,
  config,
  isSelected,
  isFocused,
  hasArchiveMailbox,
  onToggleOne,
  onFocusAndOpen,
  onToggleStar,
  onArchive,
  onTrash,
  onMarkRead,
}: ThreadRowProps) {
  const participantLabels = thread.participants
    .map((p) => resolveDisplayContact(p, config).shorthand)
    .slice(0, 3);
  const participantStr = participantLabels.length > 0 ? participantLabels.join(', ') : '(unknown)';

  return (
    <div
      role="row"
      onClick={() => onFocusAndOpen(idx, thread.threadId)}
      className={`group flex items-center gap-3 h-10 px-4 cursor-pointer transition-colors ${
        isSelected
          ? 'bg-[var(--surface-active)]'
          : thread.isUnread
            ? 'bg-[var(--surface-unread)]'
            : 'bg-[var(--surface-read)]'
      } hover:bg-[var(--surface-hover)] ${isFocused ? 'ring-1 ring-inset ring-[var(--accent)]/50' : ''}`}
    >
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

      {/* Subject — 1-line body snippet */}
      <div className="flex-1 min-w-0 flex items-baseline gap-1.5 text-sm">
        <span
          className={`truncate max-w-[45%] shrink-0 ${
            thread.isUnread ? 'font-semibold text-[var(--fg)]' : 'font-normal text-[var(--fg)]'
          }`}
        >
          {thread.subject}
        </span>
        {thread.preview && (
          <span className="truncate text-[var(--fg-muted)] font-normal">
            — {cleanPreviewSnippet(thread.preview)}
          </span>
        )}
      </div>

      {/* Right meta / hover quick actions (fixed height to prevent row jump on hover) */}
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
          {hasArchiveMailbox && (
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
  );
});

interface ThreadListProps {
  title: string;
  threads: ThreadSummary[];
  total: number;
  loading: boolean;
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
  onTrash: (threadIds: string[]) => void;
  onMarkRead: (threadIds: string[], markRead: boolean) => void;
  onToggleUnreadFilter: () => void;
  onToggleAttachmentsFilter: () => void;
  onRefresh: () => void;
}

export function ThreadList({
  title,
  threads,
  total,
  loading,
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
  onTrash,
  onMarkRead,
  onToggleUnreadFilter,
  onToggleAttachmentsFilter,
  onRefresh,
}: ThreadListProps) {
  const allSelected = threads.length > 0 && selectedIds.size === threads.length;
  const selectedList = [...selectedIds];

  const toggleAll = () => {
    if (allSelected) {
      onSelectChange(new Set());
    } else {
      onSelectChange(new Set(threads.map((t) => t.threadId)));
    }
  };

  const toggleOne = useCallback(
    (id: string) => {
      const next = new Set(selectedIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      onSelectChange(next);
    },
    [onSelectChange, selectedIds],
  );

  const handleFocusAndOpen = useCallback(
    (idx: number, threadId: string) => {
      onFocusIndex(idx);
      onOpenThread(threadId);
    },
    [onFocusIndex, onOpenThread],
  );

  return (
    <div className="flex flex-col h-full bg-[var(--surface)]">
      {/* Toolbar */}
      <div className="flex items-center gap-2 px-4 py-2 border-b border-[var(--border)] shrink-0">
        <input
          type="checkbox"
          checked={allSelected}
          onChange={toggleAll}
          aria-label="Select all conversations"
          className="w-4 h-4 rounded accent-[var(--accent)] cursor-pointer"
        />

        {selectedList.length > 0 ? (
          <div className="flex items-center gap-1 ml-2">
            {hasArchiveMailbox && (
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
              title="Delete (#)"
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
            <span className="text-xs text-[var(--fg-muted)] ml-2">{selectedList.length} selected</span>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={onRefresh}
              title="Refresh"
              className="p-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>

            <span className="text-sm font-semibold ml-1 mr-3">{title}</span>

            <button
              type="button"
              onClick={onToggleUnreadFilter}
              className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors cursor-pointer ${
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
              className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors cursor-pointer flex items-center gap-1 ${
                onlyAttachments
                  ? 'bg-[var(--accent-bg)] border-[var(--accent)] text-[var(--accent)]'
                  : 'border-[var(--border)] text-[var(--fg-muted)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              <Paperclip className="w-3 h-3" />
              Attachments
            </button>
          </>
        )}

        <div className="ml-auto text-xs text-[var(--fg-muted)] tabular-nums">
          {threads.length > 0 ? `1–${threads.length} of ${total}` : '0 conversations'}
        </div>
      </div>

      {/* Thread rows */}
      <div className="flex-1 overflow-y-auto divide-y divide-[var(--border)]">
        {loading && threads.length === 0 ? (
          <div className="p-12 text-center text-sm text-[var(--fg-muted)]">Loading conversations…</div>
        ) : threads.length === 0 ? (
          <div className="p-12 text-center text-sm text-[var(--fg-muted)]">No conversations here.</div>
        ) : (
          threads.map((thread, idx) => (
            <ThreadRow
              key={thread.threadId}
              thread={thread}
              idx={idx}
              config={config}
              isSelected={selectedIds.has(thread.threadId)}
              isFocused={idx === focusedIndex}
              hasArchiveMailbox={hasArchiveMailbox}
              onToggleOne={toggleOne}
              onFocusAndOpen={handleFocusAndOpen}
              onToggleStar={onToggleStar}
              onArchive={onArchive}
              onTrash={onTrash}
              onMarkRead={onMarkRead}
            />
          ))
        )}
      </div>
    </div>
  );
}
