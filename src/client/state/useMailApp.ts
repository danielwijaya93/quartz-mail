import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailFull, Identity, Mailbox, ThreadSummary } from '../../shared/jmap-types.js';
import { fetchBootstrap, JmapClient } from '../jmap/client.js';
import { sendEmail, type ComposePayload } from '../jmap/compose.js';
import {
  fetchConversation,
  fetchEmailBodies,
  fetchThreadList,
  type LightweightMember,
  type ThreadListFilter,
} from '../jmap/queries.js';
import { JmapEventStream, type SseStatus } from '../jmap/sse.js';

export type NavTarget =
  | { kind: 'mailbox'; mailboxId: string }
  | { kind: 'starred' }
  | { kind: 'contact'; email: string; shorthand: string };

export interface MailAppState {
  loading: boolean;
  error: string | null;
  config: ClientConfig | null;
  client: JmapClient | null;
  mailboxes: Mailbox[];
  identities: Identity[];
  nav: NavTarget | null;
  onlyUnread: boolean;
  onlyAttachments: boolean;
  threads: ThreadSummary[];
  threadsTotal: number;
  threadsLoading: boolean;
  selectedThreadIds: Set<string>;
  focusedIndex: number;
  activeThreadId: string | null;
  conversation: EmailFull[];
  conversationLoading: boolean;
  expandedEmailIds: Set<string>;
  loadingBodyIds: Set<string>;
  sseStatus: SseStatus;
  toast: string | null;
}

export function useMailApp() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [config, setConfig] = useState<ClientConfig | null>(null);
  const [client, setClient] = useState<JmapClient | null>(null);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [identities, setIdentities] = useState<Identity[]>([]);

  const [nav, setNav] = useState<NavTarget | null>(null);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [onlyAttachments, setOnlyAttachments] = useState(false);

  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadsTotal, setThreadsTotal] = useState(0);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(new Set());
  const [focusedIndex, setFocusedIndex] = useState(0);

  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [conversation, setConversation] = useState<EmailFull[]>([]);
  const [conversationLoading, setConversationLoading] = useState(false);
  const [expandedEmailIds, setExpandedEmailIds] = useState<Set<string>>(new Set());
  const [loadingBodyIds, setLoadingBodyIds] = useState<Set<string>>(new Set());

  const [sseStatus, setSseStatus] = useState<SseStatus>('connecting');
  const [toast, setToast] = useState<string | null>(null);

  const memberCacheRef = useRef<Map<string, LightweightMember>>(new Map());
  const bodyCacheRef = useRef<Map<string, EmailFull['bodyValues']>>(new Map());
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Refs for latest state inside SSE callbacks without re-subscribing
  const navRef = useRef(nav);
  navRef.current = nav;
  const mailboxesRef = useRef(mailboxes);
  mailboxesRef.current = mailboxes;
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  const expandedEmailIdsRef = useRef(expandedEmailIds);
  expandedEmailIdsRef.current = expandedEmailIds;
  const onlyUnreadRef = useRef(onlyUnread);
  onlyUnreadRef.current = onlyUnread;
  const onlyAttachmentsRef = useRef(onlyAttachments);
  onlyAttachmentsRef.current = onlyAttachments;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }, []);

  const buildFilter = useCallback(
    (target: NavTarget | null, unread: boolean, att: boolean): ThreadListFilter => {
      const f: ThreadListFilter = {};
      if (target?.kind === 'mailbox') f.mailboxId = target.mailboxId;
      if (target?.kind === 'starred') f.onlyStarred = true;
      if (target?.kind === 'contact') f.fromEmail = target.email;
      if (unread) f.onlyUnread = true;
      if (att) f.onlyAttachments = true;
      return f;
    },
    [],
  );

  const loadThreads = useCallback(
    async (
      c: JmapClient,
      target: NavTarget | null,
      mbs: Mailbox[],
      unread = false,
      att = false,
      silent = false,
    ) => {
      if (!target) return;
      if (!silent) setThreadsLoading(true);
      try {
        const res = await fetchThreadList(c, buildFilter(target, unread, att), mbs, memberCacheRef.current, 50, 0);
        setThreads(res.threads);
        setThreadsTotal(res.total);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to load messages');
      } finally {
        if (!silent) setThreadsLoading(false);
      }
    },
    [buildFilter, showToast],
  );

  const openThread = useCallback(
    async (threadId: string) => {
      if (!client) return;
      setActiveThreadId(threadId);
      setConversationLoading(true);
      try {
        const { emails, expandedIds } = await fetchConversation(client, threadId, bodyCacheRef.current);
        setConversation(emails);
        setExpandedEmailIds(expandedIds);

        // Auto-mark unread messages in this thread as read ($seen)
        const unreadIds = emails.filter((e) => !e.keywords['$seen']).map((e) => e.id);
        if (unreadIds.length > 0) {
          const patch: Record<string, Record<string, unknown>> = {};
          for (const id of unreadIds) {
            patch[id] = { 'keywords/$seen': true };
            const cached = memberCacheRef.current.get(id);
            if (cached) cached.keywords = { ...cached.keywords, $seen: true };
          }
          setThreads((prev) => prev.map((t) => (t.threadId === threadId ? { ...t, isUnread: false } : t)));
          setConversation((prev) =>
            prev.map((e) => (unreadIds.includes(e.id) ? { ...e, keywords: { ...e.keywords, $seen: true } } : e)),
          );
          client.updateEmails(patch).catch(() => {});
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to open thread');
      } finally {
        setConversationLoading(false);
      }
    },
    [client, showToast],
  );

  const toggleExpandMessage = useCallback(
    async (emailId: string) => {
      setExpandedEmailIds((prev) => {
        const next = new Set(prev);
        if (next.has(emailId)) {
          next.delete(emailId);
        } else {
          next.add(emailId);
        }
        return next;
      });

      if (client && !bodyCacheRef.current.has(emailId)) {
        setLoadingBodyIds((prev) => new Set(prev).add(emailId));
        try {
          const fetched = await fetchEmailBodies(client, [emailId]);
          const bv = fetched.get(emailId);
          if (bv) {
            bodyCacheRef.current.set(emailId, bv);
            setConversation((prev) => prev.map((e) => (e.id === emailId ? { ...e, bodyValues: bv } : e)));
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to load message body');
        } finally {
          setLoadingBodyIds((prev) => {
            const next = new Set(prev);
            next.delete(emailId);
            return next;
          });
        }
      }
    },
    [client, showToast],
  );

  const loadFullMessageBody = useCallback(
    async (emailId: string) => {
      if (!client) return;
      setLoadingBodyIds((prev) => new Set(prev).add(emailId));
      try {
        const fetched = await fetchEmailBodies(client, [emailId], 5 * 1024 * 1024);
        const bv = fetched.get(emailId);
        if (bv) {
          bodyCacheRef.current.set(emailId, bv);
          setConversation((prev) => prev.map((e) => (e.id === emailId ? { ...e, bodyValues: bv } : e)));
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to load full message');
      } finally {
        setLoadingBodyIds((prev) => {
          const next = new Set(prev);
          next.delete(emailId);
          return next;
        });
      }
    },
    [client, showToast],
  );

  const expandOrCollapseAll = useCallback(async () => {
    if (!client || conversation.length === 0) return;
    const allExpanded = conversation.every((e) => expandedEmailIds.has(e.id));
    if (allExpanded) {
      const latest = conversation[conversation.length - 1];
      setExpandedEmailIds(latest ? new Set([latest.id]) : new Set());
      return;
    }

    const allIds = conversation.map((e) => e.id);
    setExpandedEmailIds(new Set(allIds));
    const missing = allIds.filter((id) => !bodyCacheRef.current.has(id));
    if (missing.length > 0) {
      setLoadingBodyIds((prev) => {
        const next = new Set(prev);
        for (const id of missing) next.add(id);
        return next;
      });
      try {
        const fetched = await fetchEmailBodies(client, missing);
        for (const [id, bv] of fetched) {
          bodyCacheRef.current.set(id, bv);
        }
        setConversation((prev) =>
          prev.map((e) => (bodyCacheRef.current.has(e.id) ? { ...e, bodyValues: bodyCacheRef.current.get(e.id) } : e)),
        );
      } finally {
        setLoadingBodyIds(new Set());
      }
    }
  }, [client, conversation, expandedEmailIds]);

  const refreshMailboxes = useCallback(async (c: JmapClient) => {
    const { mailboxes: mbs, identities: ids } = await c.fetchMailboxesAndIdentities();
    setMailboxes(mbs);
    setIdentities(ids);
    return mbs;
  }, []);

  // Bootstrap once on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const basePath = import.meta.env.BASE_URL.replace(/\/+$/, '');
        const boot = await fetchBootstrap(basePath);
        if (cancelled) return;
        const jmapClient = new JmapClient(boot.session);
        setConfig(boot.config);
        setClient(jmapClient);

        const mbs = await refreshMailboxes(jmapClient);
        if (cancelled) return;

        const inbox = mbs.find((m) => m.role === 'inbox') ?? mbs[0];
        if (inbox) {
          const initialNav: NavTarget = { kind: 'mailbox', mailboxId: inbox.id };
          setNav(initialNav);
          await loadThreads(jmapClient, initialNav, mbs);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to initialize Quartz Mail');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [loadThreads, refreshMailboxes]);

  // Real-time SSE sync
  useEffect(() => {
    if (!client) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingTypes = new Set<string>();

    const flushSync = async () => {
      const types = new Set(pendingTypes);
      pendingTypes.clear();
      try {
        let mbs = mailboxesRef.current;
        if (types.has('Mailbox') || types.has('ALL')) {
          mbs = await refreshMailboxes(client);
        }
        if (types.has('Email') || types.has('Thread') || types.has('ALL')) {
          // Clear member cache entries that may have mutated keywords/mailboxes
          memberCacheRef.current.clear();
          await loadThreads(
            client,
            navRef.current,
            mbs,
            onlyUnreadRef.current,
            onlyAttachmentsRef.current,
            true,
          );
          if (activeThreadIdRef.current) {
            const openThreadId = activeThreadIdRef.current;
            const prevIds = new Set(conversationRef.current.map((e) => e.id));
            const prevExpanded = new Set(expandedEmailIdsRef.current);
            const { emails } = await fetchConversation(
              client,
              openThreadId,
              bodyCacheRef.current,
              prevExpanded,
            );
            // Only apply if user is still viewing the same thread
            if (activeThreadIdRef.current === openThreadId) {
              const newlyArrived = emails.filter((e) => !prevIds.has(e.id));
              const nextExpanded = new Set(prevExpanded);
              for (const email of newlyArrived) {
                nextExpanded.add(email.id);
              }

              // Auto-mark newly arrived unread replies as $seen if tab is visible
              const unreadNewIds =
                document.visibilityState === 'visible'
                  ? newlyArrived.filter((e) => !e.keywords['$seen']).map((e) => e.id)
                  : [];

              if (unreadNewIds.length > 0) {
                const patch: Record<string, Record<string, unknown>> = {};
                for (const id of unreadNewIds) {
                  patch[id] = { 'keywords/$seen': true };
                  const cached = memberCacheRef.current.get(id);
                  if (cached) cached.keywords = { ...cached.keywords, $seen: true };
                }
                const unreadSet = new Set(unreadNewIds);
                setConversation(
                  emails.map((e) => (unreadSet.has(e.id) ? { ...e, keywords: { ...e.keywords, $seen: true } } : e)),
                );
                setThreads((prev) =>
                  prev.map((t) => (t.threadId === openThreadId ? { ...t, isUnread: false } : t)),
                );
                client.updateEmails(patch).catch(() => {});
              } else {
                setConversation(emails);
              }
              setExpandedEmailIds(nextExpanded);
            }
          }
        }
      } catch {
        // Silent background sync error
      }
    };

    const scheduleSync = (types: Iterable<string>) => {
      for (const t of types) pendingTypes.add(t);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(flushSync, 300);
    };

    const stream = new JmapEventStream(client.buildEventSourceUrl(), client.accountId, {
      onStateChange: (changed) => scheduleSync(changed),
      onResyncNeeded: () => scheduleSync(['ALL']),
      onStatusChange: setSseStatus,
    });
    stream.start();

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      stream.stop();
    };
  }, [client, loadThreads, refreshMailboxes]);

  // Reload list when nav or filter pills change
  const navigateTo = useCallback(
    (target: NavTarget) => {
      setNav(target);
      setActiveThreadId(null);
      setSelectedThreadIds(new Set());
      setFocusedIndex(0);
      if (client) {
        loadThreads(client, target, mailboxes, onlyUnread, onlyAttachments);
      }
    },
    [client, loadThreads, mailboxes, onlyUnread, onlyAttachments],
  );

  const toggleUnreadFilter = useCallback(() => {
    const next = !onlyUnread;
    setOnlyUnread(next);
    if (client && nav) loadThreads(client, nav, mailboxes, next, onlyAttachments);
  }, [client, loadThreads, mailboxes, nav, onlyAttachments, onlyUnread]);

  const toggleAttachmentsFilter = useCallback(() => {
    const next = !onlyAttachments;
    setOnlyAttachments(next);
    if (client && nav) loadThreads(client, nav, mailboxes, onlyUnread, next);
  }, [client, loadThreads, mailboxes, nav, onlyAttachments, onlyUnread]);

  const manualRefresh = useCallback(async () => {
    if (!client) return;
    memberCacheRef.current.clear();
    const mbs = await refreshMailboxes(client);
    await loadThreads(client, nav, mbs, onlyUnread, onlyAttachments);
    if (activeThreadId) {
      const { emails } = await fetchConversation(client, activeThreadId, bodyCacheRef.current);
      setConversation(emails);
    }
  }, [activeThreadId, client, loadThreads, nav, onlyAttachments, onlyUnread, refreshMailboxes]);

  // --- Optimistic Thread & Email Mutations ---
  const mutateThreadsRead = useCallback(
    async (threadIds: string[], markRead: boolean) => {
      if (!client || threadIds.length === 0) return;
      const targets = threads.filter((t) => threadIds.includes(t.threadId));
      const patch: Record<string, Record<string, unknown>> = {};
      for (const t of targets) {
        for (const eid of t.emailIds) {
          patch[eid] = { 'keywords/$seen': markRead ? true : null };
          const m = memberCacheRef.current.get(eid);
          if (m) m.keywords = { ...m.keywords, $seen: markRead };
        }
      }
      setThreads((prev) =>
        prev.map((t) => (threadIds.includes(t.threadId) ? { ...t, isUnread: !markRead } : t)),
      );
      try {
        await client.updateEmails(patch);
        await refreshMailboxes(client);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update read state');
        manualRefresh();
      }
    },
    [client, manualRefresh, refreshMailboxes, showToast, threads],
  );

  const toggleStarThread = useCallback(
    async (threadId: string) => {
      if (!client) return;
      const t = threads.find((x) => x.threadId === threadId);
      if (!t) return;
      const nextStar = !t.isStarred;
      const patch: Record<string, Record<string, unknown>> = {};
      if (nextStar) {
        patch[t.representativeEmailId] = { 'keywords/$flagged': true };
      } else {
        for (const eid of t.emailIds) {
          patch[eid] = { 'keywords/$flagged': null };
        }
      }
      setThreads((prev) => prev.map((x) => (x.threadId === threadId ? { ...x, isStarred: nextStar } : x)));
      if (activeThreadId === threadId) {
        setConversation((prev) =>
          prev.map((e) =>
            nextStar
              ? e.id === t.representativeEmailId
                ? { ...e, keywords: { ...e.keywords, $flagged: true } }
                : e
              : { ...e, keywords: { ...e.keywords, $flagged: false } },
          ),
        );
      }
      try {
        await client.updateEmails(patch);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update star');
        manualRefresh();
      }
    },
    [activeThreadId, client, manualRefresh, showToast, threads],
  );

  const toggleStarMessage = useCallback(
    async (emailId: string) => {
      if (!client) return;
      const msg = conversation.find((e) => e.id === emailId);
      if (!msg) return;
      const nextStar = !msg.keywords['$flagged'];
      setConversation((prev) =>
        prev.map((e) => (e.id === emailId ? { ...e, keywords: { ...e.keywords, $flagged: nextStar } } : e)),
      );
      try {
        await client.updateEmails({ [emailId]: { 'keywords/$flagged': nextStar ? true : null } });
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update star');
      }
    },
    [client, conversation, showToast],
  );

  const archiveThreads = useCallback(
    async (threadIds: string[]) => {
      if (!client || threadIds.length === 0) return;
      const archiveMb = mailboxes.find((m) => m.role === 'archive');
      const inboxMb = mailboxes.find((m) => m.role === 'inbox');
      if (!archiveMb) {
        showToast('No Archive mailbox exists on this server');
        return;
      }

      const targets = threads.filter((t) => threadIds.includes(t.threadId));
      const patch: Record<string, Record<string, unknown>> = {};
      for (const t of targets) {
        for (const eid of t.emailIds) {
          // Move out of inbox into archive (never send empty mailboxIds)
          const updateObj: Record<string, unknown> = { [`mailboxIds/${archiveMb.id}`]: true };
          if (inboxMb) updateObj[`mailboxIds/${inboxMb.id}`] = null;
          patch[eid] = updateObj;
        }
      }

      setThreads((prev) => prev.filter((t) => !threadIds.includes(t.threadId)));
      setSelectedThreadIds(new Set());
      if (activeThreadId && threadIds.includes(activeThreadId)) setActiveThreadId(null);
      showToast(threadIds.length === 1 ? 'Conversation archived' : `${threadIds.length} conversations archived`);

      try {
        await client.updateEmails(patch);
        await refreshMailboxes(client);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to archive');
        manualRefresh();
      }
    },
    [activeThreadId, client, mailboxes, manualRefresh, refreshMailboxes, showToast, threads],
  );

  const trashThreads = useCallback(
    async (threadIds: string[]) => {
      if (!client || threadIds.length === 0) return;
      const trashMb = mailboxes.find((m) => m.role === 'trash');
      const inTrash = nav?.kind === 'mailbox' && trashMb && nav.mailboxId === trashMb.id;

      const targets = threads.filter((t) => threadIds.includes(t.threadId));
      const allEmailIds = targets.flatMap((t) => t.emailIds);

      setThreads((prev) => prev.filter((t) => !threadIds.includes(t.threadId)));
      setSelectedThreadIds(new Set());
      if (activeThreadId && threadIds.includes(activeThreadId)) setActiveThreadId(null);

      try {
        if (inTrash || !trashMb) {
          await client.updateEmails({}, allEmailIds);
          showToast('Deleted permanently');
        } else {
          const patch: Record<string, Record<string, unknown>> = {};
          for (const eid of allEmailIds) {
            patch[eid] = { mailboxIds: { [trashMb.id]: true } };
          }
          await client.updateEmails(patch);
          showToast(threadIds.length === 1 ? 'Moved to Trash' : `${threadIds.length} moved to Trash`);
        }
        await refreshMailboxes(client);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to delete');
        manualRefresh();
      }
    },
    [activeThreadId, client, mailboxes, manualRefresh, nav, refreshMailboxes, showToast, threads],
  );

  const handleSendEmail = useCallback(
    async (payload: ComposePayload) => {
      if (!client || !config) throw new Error('Not connected');
      await sendEmail(client, mailboxes, identities, config.accountEmail, payload);
      showToast('Message sent');
      // Refresh thread if replying in-place
      if (activeThreadId) {
        const { emails } = await fetchConversation(client, activeThreadId, bodyCacheRef.current);
        setConversation(emails);
        const latest = emails[emails.length - 1];
        if (latest) {
          setExpandedEmailIds((prev) => new Set(prev).add(latest.id));
        }
      }
      refreshMailboxes(client).catch(() => {});
    },
    [activeThreadId, client, config, identities, mailboxes, refreshMailboxes, showToast],
  );

  return {
    loading,
    error,
    config,
    client,
    mailboxes,
    identities,
    nav,
    onlyUnread,
    onlyAttachments,
    threads,
    threadsTotal,
    threadsLoading,
    selectedThreadIds,
    setSelectedThreadIds,
    focusedIndex,
    setFocusedIndex,
    activeThreadId,
    setActiveThreadId,
    conversation,
    conversationLoading,
    expandedEmailIds,
    loadingBodyIds,
    sseStatus,
    toast,
    showToast,
    navigateTo,
    toggleUnreadFilter,
    toggleAttachmentsFilter,
    manualRefresh,
    openThread,
    toggleExpandMessage,
    loadFullMessageBody,
    expandOrCollapseAll,
    mutateThreadsRead,
    toggleStarThread,
    toggleStarMessage,
    archiveThreads,
    trashThreads,
    handleSendEmail,
  };
}
