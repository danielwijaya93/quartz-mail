import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Menu } from 'lucide-react';
import type { EmailAddress, EmailBodyPart } from '../shared/jmap-types.js';
import { useMailApp } from './state/useMailApp.js';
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

export function App() {
  const app = useMailApp();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeInitialTo, setComposeInitialTo] = useState<string | undefined>(undefined);
  const [previewAttachment, setPreviewAttachment] = useState<EmailBodyPart | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [replyTrigger, setReplyTrigger] = useState(0);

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
  });
  shortcutStateRef.current = { app, composeOpen, shortcutsOpen, previewAttachment };

  // Stable global keyboard shortcuts listener (attached once)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;

      const { app: cur, composeOpen: isCompose, shortcutsOpen: isHelp, previewAttachment: preview } =
        shortcutStateRef.current;

      if (e.key === '?' && !isCompose && !preview) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }

      // Disable list/thread shortcuts while any modal or overlay is active
      if (isCompose || isHelp || preview) return;

      if (e.key === 'c') {
        e.preventDefault();
        setComposeInitialTo(undefined);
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
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="px-4 py-2 rounded-lg bg-[var(--accent)] text-white text-sm font-medium cursor-pointer"
        >
          Retry
        </button>
      </div>
    );
  }

  const nav = app.nav;
  const activeNavTitle =
    nav?.kind === 'mailbox'
      ? app.mailboxes.find((m) => m.id === nav.mailboxId)?.name ?? 'Mail'
      : nav?.kind === 'starred'
        ? 'Starred'
        : nav?.kind === 'contact'
          ? nav.shorthand
          : 'Mail';

  const activeIdx = app.activeThreadId ? app.threads.findIndex((t) => t.threadId === app.activeThreadId) : -1;
  const hasArchiveMailbox = app.mailboxes.some((m) => m.role === 'archive');
  const defaultComposeTo = nav?.kind === 'contact' ? nav.shorthand : undefined;

  return (
    <div className="h-full flex flex-col bg-[var(--bg)] text-[var(--fg)]">
      {/* Top Bar */}
      <header className="h-13 px-3 border-b border-[var(--border)] bg-[var(--bg)] flex items-center gap-3 shrink-0">
        <button
          type="button"
          onClick={() => setSidebarCollapsed((c) => !c)}
          aria-label="Toggle sidebar"
          className="p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] cursor-pointer"
        >
          <Menu className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={() => app.setActiveThreadId(null)}
          className="flex items-center gap-2 font-semibold text-sm tracking-tight cursor-pointer"
        >
          <span className="w-6 h-6 rounded-lg bg-[var(--accent)] text-white flex items-center justify-center text-xs font-bold">
            Q
          </span>
          <span>Quartz Mail</span>
        </button>

        <div className="ml-auto flex items-center gap-1.5">
          <span
            title={`Live sync: ${app.sseStatus}`}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs text-[var(--fg-muted)]"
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
            <span className="hidden sm:inline">{app.sseStatus === 'connected' ? 'Live' : app.sseStatus}</span>
          </span>

          <button
            type="button"
            onClick={() => setShortcutsOpen(true)}
            title="Keyboard shortcuts (?)"
            aria-label="Keyboard shortcuts"
            className="p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] cursor-pointer"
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
          onNavigate={app.navigateTo}
          onCompose={(to) => {
            setComposeInitialTo(to ?? defaultComposeTo);
            setComposeOpen(true);
          }}
        />

        <main className="flex-1 min-w-0 h-full overflow-hidden">
          {app.activeThreadId ? (
            <ThreadView
              threadId={app.activeThreadId}
              emails={app.conversation}
              loading={app.conversationLoading}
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
              onTrash={() => app.trashThreads([app.activeThreadId!])}
              onMarkUnread={() => {
                const tid = app.activeThreadId!;
                app.mutateThreadsRead([tid], false);
                app.setActiveThreadId(null);
              }}
              onToggleExpand={app.toggleExpandMessage}
              onExpandOrCollapseAll={app.expandOrCollapseAll}
              onToggleStarMessage={app.toggleStarMessage}
              onLoadFullBody={app.loadFullMessageBody}
              onSend={app.handleSendEmail}
              onPreviewAttachment={setPreviewAttachment}
            />
          ) : (
            <ThreadList
              title={activeNavTitle}
              threads={app.threads}
              total={app.threadsTotal}
              loading={app.threadsLoading}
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
              onTrash={app.trashThreads}
              onMarkRead={app.mutateThreadsRead}
              onToggleUnreadFilter={app.toggleUnreadFilter}
              onToggleAttachmentsFilter={app.toggleAttachmentsFilter}
              onRefresh={app.manualRefresh}
            />
          )}
        </main>
      </div>

      {/* Floating Compose Drawer (lazy-loaded) */}
      {composeOpen && (
        <Suspense fallback={null}>
          <ComposeModal
            open={composeOpen}
            initialTo={composeInitialTo}
            config={app.config}
            client={app.client}
            knownContacts={knownContacts}
            onSend={app.handleSendEmail}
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

      {/* Toast Notification */}
      {app.toast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-sm shadow-lg"
        >
          {app.toast}
        </div>
      )}
    </div>
  );
}
