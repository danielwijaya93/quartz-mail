import { useEffect, useMemo, useState } from 'react';
import { Keyboard, Menu } from 'lucide-react';
import type { EmailAddress, EmailBodyPart } from '../shared/jmap-types.js';
import { useMailApp } from './state/useMailApp.js';
import { AttachmentPreview } from './components/AttachmentPreview.js';
import { ComposeModal } from './components/ComposeModal.js';
import { ShortcutHelp } from './components/ShortcutHelp.js';
import { Sidebar } from './components/Sidebar.js';
import { ThemeToggle } from './components/ThemeToggle.js';
import { ThreadList } from './components/ThreadList.js';
import { ThreadView } from './components/ThreadView.js';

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

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '?') {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (e.key === 'c') {
        e.preventDefault();
        setComposeInitialTo(undefined);
        setComposeOpen(true);
        return;
      }

      if (app.activeThreadId) {
        if (e.key === 'Escape') {
          e.preventDefault();
          app.setActiveThreadId(null);
        } else if (e.key === 'r') {
          e.preventDefault();
          setReplyTrigger((n) => n + 1);
        } else if (e.key === 'e') {
          e.preventDefault();
          app.archiveThreads([app.activeThreadId]);
        } else if (e.key === '#') {
          e.preventDefault();
          app.trashThreads([app.activeThreadId]);
        } else if (e.key === 's') {
          e.preventDefault();
          app.toggleStarThread(app.activeThreadId);
        }
        return;
      }

      // Thread list shortcuts
      if (e.key === 'j') {
        e.preventDefault();
        app.setFocusedIndex((i) => Math.min(i + 1, Math.max(0, app.threads.length - 1)));
      } else if (e.key === 'k') {
        e.preventDefault();
        app.setFocusedIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === 'Enter' || e.key === 'o') {
        const focused = app.threads[app.focusedIndex];
        if (focused) {
          e.preventDefault();
          app.openThread(focused.threadId);
        }
      } else if (e.key === 'x') {
        const focused = app.threads[app.focusedIndex];
        if (focused) {
          e.preventDefault();
          const next = new Set(app.selectedThreadIds);
          if (next.has(focused.threadId)) next.delete(focused.threadId);
          else next.add(focused.threadId);
          app.setSelectedThreadIds(next);
        }
      } else if (e.key === 'e') {
        const targets =
          app.selectedThreadIds.size > 0
            ? [...app.selectedThreadIds]
            : app.threads[app.focusedIndex]
              ? [app.threads[app.focusedIndex]!.threadId]
              : [];
        if (targets.length > 0) {
          e.preventDefault();
          app.archiveThreads(targets);
        }
      } else if (e.key === '#') {
        const targets =
          app.selectedThreadIds.size > 0
            ? [...app.selectedThreadIds]
            : app.threads[app.focusedIndex]
              ? [app.threads[app.focusedIndex]!.threadId]
              : [];
        if (targets.length > 0) {
          e.preventDefault();
          app.trashThreads(targets);
        }
      } else if (e.key === 's') {
        const focused = app.threads[app.focusedIndex];
        if (focused) {
          e.preventDefault();
          app.toggleStarThread(focused.threadId);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [app]);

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

      {/* Floating Compose Drawer */}
      <ComposeModal
        open={composeOpen}
        initialTo={composeInitialTo}
        config={app.config}
        client={app.client}
        knownContacts={knownContacts}
        onSend={app.handleSendEmail}
        onClose={() => setComposeOpen(false)}
      />

      {/* Native <dialog> Attachment Preview */}
      <AttachmentPreview
        attachment={previewAttachment}
        client={app.client}
        onClose={() => setPreviewAttachment(null)}
      />

      {/* Native <dialog> Keyboard Shortcuts */}
      <ShortcutHelp open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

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
