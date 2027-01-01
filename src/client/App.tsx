import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, Keyboard, Menu, Search, X } from 'lucide-react';
import type { EmailAddress, EmailBodyPart, EmailFull } from '../shared/jmap-types.js';
import { WORKFLOW_STATUS_META } from '../shared/workflow.js';
import { stripHtmlToText, type UploadedAttachment } from './jmap/compose.js';
import { useMailApp } from './state/useMailApp.js';
import { newComposeDraftKey } from './utils/drafts.js';
import { resolveDisplayContact } from './utils/contacts.js';
import { cleanPreviewSnippet } from './utils/format.js';
import {
  getNotificationState,
  showEmailNotification,
  toggleNotifications,
  updateTabBadge,
  type NotificationState,
} from './utils/notifications.js';
import { Sidebar } from './components/Sidebar.js';
import { ThemeToggle } from './components/ThemeToggle.js';
import { ThreadList } from './components/ThreadList.js';
import { ThreadView } from './components/ThreadView.js';

const AttachmentPreview = lazy(() =>
  import('./components/AttachmentPreview.js').then((m) => ({ default: m.AttachmentPreview })),
);
const ComposeModal = lazy(() =>
  import('./components/ComposeModal.js').then((m) => ({ default: m.ComposeModal })),
);
const ShortcutHelp = lazy(() =>
  import('./components/ShortcutHelp.js').then((m) => ({ default: m.ShortcutHelp })),
);

function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

interface ComposeDraftInit {
  to?: EmailAddress[] | string;
  cc?: EmailAddress[] | string;
  subject?: string;
  body?: string;
  attachments?: UploadedAttachment[];
  replaceDraftId?: string;
  draftKey?: string;
  skipRestoreDraft?: boolean;
}

export function App() {
  const app = useMailApp();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeInit, setComposeInit] = useState<ComposeDraftInit>({});
  const [previewAttachment, setPreviewAttachment] = useState<EmailBodyPart | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [notifState, setNotifState] = useState<NotificationState>(() => getNotificationState());
  const seenInboxRef = useRef<Map<string, string> | null>(null);

  const inboxUnreadCount = useMemo(
    () => app.mailboxes.find((m) => m.role === 'inbox')?.unreadThreads ?? 0,
    [app.mailboxes],
  );

  // Sync browser tab title + favicon unread dot
  useEffect(() => {
    updateTabBadge(inboxUnreadCount);
  }, [inboxUnreadCount]);

  // Fire desktop notifications for newly arriving unread Inbox messages
  useEffect(() => {
    const config = app.config;
    if (!config || app.loading) return;
    const inboxMailbox = app.mailboxes.find((m) => m.role === 'inbox');
    const isViewingInbox =
      app.nav?.kind === 'mailbox' &&
      inboxMailbox &&
      app.nav.mailboxId === inboxMailbox.id &&
      !app.onlyUnread &&
      !app.onlyAttachments &&
      !app.searchQuery.trim();
    const list = isViewingInbox ? app.threads : app.inboxThreads;
    if (seenInboxRef.current === null) {
      const initial = new Map<string, string>();
      for (const t of list) initial.set(t.threadId, t.receivedAt);
      seenInboxRef.current = initial;
      return;
    }

    const seen = seenInboxRef.current;
    const myEmail = config.accountEmail.toLowerCase();
    for (const t of list) {
      const prevTs = seen.get(t.threadId);
      seen.set(t.threadId, t.receivedAt);
      if (!t.isUnread) continue;
      if (prevTs !== undefined && prevTs === t.receivedAt) continue;
      const latestSender = t.latestFrom?.[0];
      if (latestSender?.email.toLowerCase() === myEmail) continue;
      const contact = resolveDisplayContact(latestSender, config);
      const snippet = cleanPreviewSnippet(t.preview);
      const body = snippet ? `${t.subject || '(no subject)'} — ${snippet}` : t.subject || '(no subject)';
      showEmailNotification({
        title: contact.shorthand,
        body,
        tag: t.threadId,
        onClick: () => app.openThread(t.threadId),
      });
    }
  }, [
    app.config,
    app.inboxThreads,
    app.loading,
    app.mailboxes,
    app.nav,
    app.onlyAttachments,
    app.onlyUnread,
    app.openThread,
    app.searchQuery,
    app.threads,
  ]);

  const handleToggleNotifications = useCallback(async () => {
    const next = await toggleNotifications();
    setNotifState(next);
    if (next === 'enabled') {
      app.showToast('Desktop notifications enabled');
    } else if (next === 'disabled') {
      app.showToast('Desktop notifications muted');
    } else if (next === 'denied') {
      app.showToast('Notifications are blocked — allow them in your browser site settings');
    } else {
      app.showToast('Desktop notifications are not supported in this browser');
    }
  }, [app]);
  const [replyTrigger, setReplyTrigger] = useState(0);

  const [searchInput, setSearchInput] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmDeleteDialogRef = useRef<HTMLDialogElement | null>(null);

  // Sync search input when cleared via navigation
  useEffect(() => {
    if (app.searchQuery === '' && searchInput !== '') {
      setSearchInput('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.searchQuery]);

  // Open/close native permanent-delete confirmation dialog
  useEffect(() => {
    const dialog = confirmDeleteDialogRef.current;
    if (!dialog) return;
    if (app.pendingPermanentDelete && !dialog.open) {
      dialog.showModal();
    } else if (!app.pendingPermanentDelete && dialog.open) {
      dialog.close();
    }
  }, [app.pendingPermanentDelete]);

  const handleSearchChange = (value: string) => {
    setSearchInput(value);
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    searchDebounceRef.current = setTimeout(() => {
      app.runSearch(value);
    }, 250);
  };

  const handleClearSearch = useCallback(() => {
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    setSearchInput('');
    app.runSearch('');
  }, [app]);

  const handleEditDraft = useCallback((email: EmailFull) => {
    const textPartId = email.textBody?.[0]?.partId ?? null;
    const htmlPartId = email.htmlBody?.[0]?.partId ?? null;
    const textVal = textPartId ? email.bodyValues?.[textPartId]?.value : undefined;
    const htmlVal = htmlPartId ? email.bodyValues?.[htmlPartId]?.value : undefined;
    const body = textVal?.trim()
      ? textVal
      : htmlVal?.trim()
        ? stripHtmlToText(htmlVal)
        : email.preview || '';
    const attachments: UploadedAttachment[] = (email.attachments ?? [])
      .filter((att): att is typeof att & { blobId: string } => Boolean(att.blobId))
      .map((att) => ({
        blobId: att.blobId,
        name: att.name || 'attachment',
        type: att.type || 'application/octet-stream',
        size: att.size,
      }));
    setComposeInit({
      to: email.to ?? [],
      cc: email.cc ?? [],
      subject: email.subject?.trim() || '',
      body,
      attachments,
      replaceDraftId: email.id,
      draftKey: `draft-${email.id}`,
      skipRestoreDraft: true,
    });
    setComposeOpen(true);
  }, []);

  const knownContacts = useMemo<EmailAddress[]>(() => {
    const seen = new Set<string>();
    const out: EmailAddress[] = [];
    for (const t of app.threads) {
      for (const p of t.participants) {
        const key = p.email.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(p);
        }
      }
    }
    return out;
  }, [app.threads]);

  const shortcutStateRef = useRef({
    app,
    composeOpen,
    shortcutsOpen,
    previewAttachment,
    mobileSidebarOpen,
  });
  shortcutStateRef.current = { app, composeOpen, shortcutsOpen, previewAttachment, mobileSidebarOpen };

  // Stable global keyboard shortcuts listener (attached once)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;

      const {
        app: cur,
        composeOpen: isCompose,
        shortcutsOpen: isHelp,
        previewAttachment: preview,
        mobileSidebarOpen: isDrawer,
      } = shortcutStateRef.current;

      if (e.key === '?' && !isCompose && !preview && !cur.pendingPermanentDelete) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }

      if (isDrawer && e.key === 'Escape') {
        e.preventDefault();
        setMobileSidebarOpen(false);
        return;
      }

      // Disable list/thread shortcuts while any modal or overlay is active
      if (isCompose || isHelp || preview || cur.pendingPermanentDelete) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (e.key === 'c') {
        e.preventDefault();
        setComposeInit({ draftKey: newComposeDraftKey() });
        setComposeOpen(true);
        return;
      }

      if (cur.activeThreadId) {
        if (e.key === 'Escape') {
          e.preventDefault();
          cur.setActiveThreadId(null);
        } else if (e.key === 'r') {
          e.preventDefault();
          setReplyTrigger((n) => n + 1);
        } else if (e.key === 'e') {
          e.preventDefault();
          cur.archiveThreads([cur.activeThreadId]);
        } else if (e.key === '#') {
          e.preventDefault();
          cur.trashThreads([cur.activeThreadId]);
        } else if (e.key === 's') {
          e.preventDefault();
          cur.toggleStarThread(cur.activeThreadId);
        }
        return;
      }

      // Thread list shortcuts
      if (e.key === 'j') {
        e.preventDefault();
        cur.setFocusedIndex((i) => Math.min(i + 1, Math.max(0, cur.threads.length - 1)));
      } else if (e.key === 'k') {
        e.preventDefault();
        cur.setFocusedIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === 'Enter' || e.key === 'o') {
        const focused = cur.threads[cur.focusedIndex];
        if (focused) {
          e.preventDefault();
          cur.openThread(focused.threadId);
        }
      } else if (e.key === 'x') {
        const focused = cur.threads[cur.focusedIndex];
        if (focused) {
          e.preventDefault();
          const next = new Set(cur.selectedThreadIds);
          if (next.has(focused.threadId)) next.delete(focused.threadId);
          else next.add(focused.threadId);
          cur.setSelectedThreadIds(next);
        }
      } else if (e.key === 'e') {
        const targets =
          cur.selectedThreadIds.size > 0
            ? [...cur.selectedThreadIds]
            : cur.threads[cur.focusedIndex]
              ? [cur.threads[cur.focusedIndex]!.threadId]
              : [];
        if (targets.length > 0) {
          e.preventDefault();
          cur.archiveThreads(targets);
        }
      } else if (e.key === '#') {
        const targets =
          cur.selectedThreadIds.size > 0
            ? [...cur.selectedThreadIds]
            : cur.threads[cur.focusedIndex]
              ? [cur.threads[cur.focusedIndex]!.threadId]
              : [];
        if (targets.length > 0) {
          e.preventDefault();
          cur.trashThreads(targets);
        }
      } else if (e.key === 's') {
        const focused = cur.threads[cur.focusedIndex];
        if (focused) {
          e.preventDefault();
          cur.toggleStarThread(focused.threadId);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  if (app.loading) {
    return (
      <div className="h-full flex items-center justify-center text-sm text-[var(--fg-muted)]">
        Connecting to Stalwart JMAP…
      </div>
    );
  }

  if (app.error || !app.config || !app.client) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 p-6 text-center">
        <h1 className="text-lg font-semibold">Unable to connect to Quartz Mail</h1>
        <p className="text-sm text-[var(--fg-muted)] max-w-md">{app.error || 'Unknown error'}</p>
        <p className="text-xs text-[var(--fg-subtle)]">Will automatically retry when back online.</p>
        <button
          type="button"
          onClick={app.retryBootstrap}
          className="px-4 py-2 rounded-lg bg-[var(--accent)] text-white text-sm font-medium cursor-pointer hover:brightness-110"
        >
          Reconnect
        </button>
      </div>
    );
  }

  const nav = app.nav;
  const activeMailbox = nav?.kind === 'mailbox' ? app.mailboxes.find((m) => m.id === nav.mailboxId) : undefined;
  const currentRole = activeMailbox?.role ?? null;
  const activeNavTitle =
    nav?.kind === 'mailbox'
      ? activeMailbox?.name ?? 'Mail'
      : nav?.kind === 'starred'
        ? 'Starred'
        : nav?.kind === 'workflow'
          ? WORKFLOW_STATUS_META[nav.status].label
          : nav?.kind === 'contact'
            ? nav.shorthand
            : 'Mail';

  const activeIdx = app.activeThreadId ? app.threads.findIndex((t) => t.threadId === app.activeThreadId) : -1;
  const hasArchiveMailbox = app.mailboxes.some((m) => m.role === 'archive');
  const defaultComposeTo = nav?.kind === 'contact' ? nav.shorthand : undefined;

  const handleToggleSidebar = () => {
    if (window.innerWidth < 768) {
      setMobileSidebarOpen((v) => !v);
    } else {
      setSidebarCollapsed((c) => !c);
    }
  };

  return (
    <div className="h-full flex flex-col bg-[var(--bg)] text-[var(--fg)]">
      {/* Top Bar */}
      <header className="h-13 px-2.5 sm:px-3 border-b border-[var(--border)] bg-[var(--bg)] flex items-center gap-2 sm:gap-3 shrink-0">
        <button
          type="button"
          onClick={handleToggleSidebar}
          aria-label="Toggle sidebar"
          className="p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] cursor-pointer shrink-0"
        >
          <Menu className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={() => app.setActiveThreadId(null)}
          className="flex items-center gap-2 font-semibold text-sm tracking-tight cursor-pointer shrink-0"
        >
          <span className="w-6 h-6 rounded-lg bg-[var(--accent)] text-white flex items-center justify-center text-xs font-bold">
            Q
          </span>
          <span className="hidden sm:inline">Quartz Mail</span>
        </button>

        {/* Search bar */}
        <div className="flex-1 max-w-md mx-1 sm:ml-4 relative">
          <Search className="w-3.5 h-3.5 text-[var(--fg-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchInput}
            onChange={(e) => handleSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                handleClearSearch();
                searchInputRef.current?.blur();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
                app.runSearch(searchInput);
              }
            }}
            placeholder="Search mail (/)"
            aria-label="Search mail"
            className="w-full h-8.5 pl-8 pr-8 rounded-full border border-[var(--border)] bg-[var(--surface)] text-sm text-[var(--fg)] placeholder:text-[var(--fg-subtle)] outline-none focus:border-[var(--accent)] transition-colors"
          />
          {searchInput && (
            <button
              type="button"
              onClick={handleClearSearch}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-full text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="ml-auto flex items-center gap-1 sm:gap-1.5 shrink-0">
          <span
            title={`Live sync: ${app.sseStatus}`}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-xs text-[var(--fg-muted)]"
          >
            <span
              className={`w-2 h-2 rounded-full ${
                app.sseStatus === 'connected'
                  ? 'bg-emerald-500'
                  : app.sseStatus === 'reconnecting'
                    ? 'bg-amber-500 animate-pulse'
                    : 'bg-slate-400'
              }`}
            />
            <span className="hidden lg:inline">{app.sseStatus === 'connected' ? 'Live' : app.sseStatus}</span>
          </span>

          {notifState !== 'unsupported' && (
            <button
              type="button"
              onClick={handleToggleNotifications}
              title={
                notifState === 'enabled'
                  ? 'Desktop notifications on (click to mute)'
                  : notifState === 'denied'
                    ? 'Desktop notifications blocked in browser settings'
                    : 'Enable desktop notifications'
              }
              aria-label="Toggle desktop notifications"
              className={`p-2 rounded-lg hover:bg-[var(--surface-hover)] cursor-pointer ${
                notifState === 'enabled'
                  ? 'text-[var(--accent)]'
                  : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
              }`}
            >
              {notifState === 'enabled' ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
            </button>
          )}

          <button
            type="button"
            onClick={() => setShortcutsOpen(true)}
            title="Keyboard shortcuts (?)"
            aria-label="Keyboard shortcuts"
            className="hidden sm:inline-flex p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] cursor-pointer"
          >
            <Keyboard className="w-4 h-4" />
          </button>

          <ThemeToggle />
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 flex min-h-0">
        <Sidebar
          mailboxes={app.mailboxes}
          config={app.config}
          nav={app.nav}
          collapsed={sidebarCollapsed}
          mobileOpen={mobileSidebarOpen}
          draftsCount={app.draftsCount}
          unreadCountByContact={app.unreadCountByContact}
          workflowCountByStatus={app.workflowCountByStatus}
          onCloseMobile={() => setMobileSidebarOpen(false)}
          onNavigate={app.navigateTo}
          onCompose={(to) => {
            setComposeInit({ to: to ?? defaultComposeTo, draftKey: newComposeDraftKey() });
            setComposeOpen(true);
          }}
        />

        <main className="flex-1 min-w-0 h-full overflow-hidden">
          {app.activeThreadId ? (
            <ThreadView
              threadId={app.activeThreadId}
              currentRole={currentRole}
              emails={app.conversation}
              loading={app.conversationLoading}
              error={app.conversationError}
              onRetry={app.retryOpenThread}
              config={app.config}
              client={app.client}
              mailboxes={app.mailboxes}
              knownContacts={knownContacts}
              expandedIds={app.expandedEmailIds}
              loadingBodyIds={app.loadingBodyIds}
              hasPrev={activeIdx > 0}
              hasNext={activeIdx >= 0 && activeIdx < app.threads.length - 1}
              hasArchiveMailbox={hasArchiveMailbox}
              replyTrigger={replyTrigger}
              onBack={() => app.setActiveThreadId(null)}
              onPrev={() => {
                if (activeIdx > 0) app.openThread(app.threads[activeIdx - 1]!.threadId);
              }}
              onNext={() => {
                if (activeIdx >= 0 && activeIdx < app.threads.length - 1) {
                  app.openThread(app.threads[activeIdx + 1]!.threadId);
                }
              }}
              onArchive={() => app.archiveThreads([app.activeThreadId!])}
              onMoveToInbox={() => app.moveThreadsToInbox([app.activeThreadId!])}
              onTrash={() => app.trashThreads([app.activeThreadId!])}
              onMarkUnread={() => {
                const tid = app.activeThreadId!;
                app.mutateThreadsRead([tid], false);
                app.setActiveThreadId(null);
              }}
              onToggleExpand={app.toggleExpandMessage}
              onExpandOrCollapseAll={app.expandOrCollapseAll}
              onToggleStarMessage={app.toggleStarMessage}
              onClearWorkflowStatus={() => app.setThreadWorkflowStatus(app.activeThreadId!, null)}
              onLoadFullBody={app.loadFullMessageBody}
              onEditDraft={handleEditDraft}
              onSend={app.handleSendEmail}
              onSaveDraft={app.handleSaveDraft}
              onDiscardDraft={app.handleDiscardDraft}
              onPreviewAttachment={setPreviewAttachment}
              onNotify={(msg) => app.showToast(msg)}
            />
          ) : (
            <ThreadList
              title={activeNavTitle}
              currentRole={currentRole}
              searchQuery={app.searchQuery}
              threads={app.threads}
              total={app.threadsTotal}
              loading={app.threadsLoading}
              loadingMore={app.loadingMore}
              error={app.threadsError}
              loadMoreError={app.loadMoreError}
              config={app.config}
              selectedIds={app.selectedThreadIds}
              focusedIndex={app.focusedIndex}
              onlyUnread={app.onlyUnread}
              onlyAttachments={app.onlyAttachments}
              hasArchiveMailbox={hasArchiveMailbox}
              onSelectChange={app.setSelectedThreadIds}
              onFocusIndex={app.setFocusedIndex}
              onOpenThread={app.openThread}
              onToggleStar={app.toggleStarThread}
              onArchive={app.archiveThreads}
              onMoveToInbox={app.moveThreadsToInbox}
              onTrash={app.trashThreads}
              onMarkRead={app.mutateThreadsRead}
              onToggleUnreadFilter={app.toggleUnreadFilter}
              onToggleAttachmentsFilter={app.toggleAttachmentsFilter}
              onRefresh={app.manualRefresh}
              onLoadMore={app.loadMoreThreads}
              onClearSearch={handleClearSearch}
              onClearFilters={app.clearFilters}
            />
          )}
        </main>
      </div>

      {/* Floating Compose Drawer (lazy-loaded) */}
      {composeOpen && (
        <Suspense fallback={null}>
          <ComposeModal
            open={composeOpen}
            initialTo={composeInit.to}
            initialCc={composeInit.cc}
            initialSubject={composeInit.subject}
            initialBody={composeInit.body}
            initialAttachments={composeInit.attachments}
            replaceDraftId={composeInit.replaceDraftId}
            draftKey={composeInit.draftKey}
            skipRestoreDraft={composeInit.skipRestoreDraft}
            config={app.config}
            client={app.client}
            knownContacts={knownContacts}
            onSend={app.handleSendEmail}
            onSaveDraft={app.handleSaveDraft}
            onDiscardDraft={app.handleDiscardDraft}
            onClose={() => setComposeOpen(false)}
          />
        </Suspense>
      )}

      {/* Native <dialog> Attachment Preview (lazy-loaded) */}
      {previewAttachment && (
        <Suspense fallback={null}>
          <AttachmentPreview
            attachment={previewAttachment}
            client={app.client}
            onClose={() => setPreviewAttachment(null)}
          />
        </Suspense>
      )}

      {/* Native <dialog> Keyboard Shortcuts (lazy-loaded) */}
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutHelp open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </Suspense>
      )}

      {/* Native <dialog> Permanent Delete Confirmation */}
      <dialog
        ref={confirmDeleteDialogRef}
        aria-labelledby="confirm-delete-title"
        onClose={() => {
          if (confirmDeleteDialogRef.current) confirmDeleteDialogRef.current.returnValue = '';
          app.cancelPermanentDelete();
        }}
        className="m-auto w-[min(400px,90vw)] rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] p-5 shadow-2xl"
      >
        <h2 id="confirm-delete-title" className="text-base font-semibold">
          Delete permanently?
        </h2>
        <p className="mt-2 text-sm text-[var(--fg-muted)]">
          {app.pendingPermanentDelete && app.pendingPermanentDelete.length > 1
            ? `These ${app.pendingPermanentDelete.length} conversations will be permanently deleted and cannot be recovered.`
            : 'This conversation will be permanently deleted and cannot be recovered.'}
        </p>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={app.cancelPermanentDelete}
            className="px-3.5 py-1.5 rounded-lg border border-[var(--border)] hover:bg-[var(--surface-hover)] text-sm font-medium cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={app.confirmPermanentDelete}
            className="px-3.5 py-1.5 rounded-lg bg-[var(--danger)] text-white text-sm font-medium hover:brightness-110 cursor-pointer"
          >
            Delete forever
          </button>
        </div>
      </dialog>

      {/* Actionable Toast Notification */}
      {app.toast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-sm shadow-lg flex items-center gap-3"
        >
          <span>{app.toast.message}</span>
          {app.toast.action && (
            <button
              type="button"
              onClick={app.toast.action.onClick}
              className="font-semibold text-blue-400 dark:text-blue-600 hover:underline cursor-pointer"
            >
              {app.toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
