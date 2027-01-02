import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailFull, Identity, Mailbox, ThreadSummary } from '../../shared/jmap-types.js';
import { isProgressDraft } from '../../shared/progress.js';
import {
  applyWorkflowStatusToKeywords,
  buildWorkflowKeywordPatch,
  WORKFLOW_STATUS_META,
  type WorkflowStatus,
} from '../../shared/workflow.js';
import { applyMailboxDelta, fetchBootstrap, isAbortError, JmapClient } from '../jmap/client.js';
import { saveDraft, sendEmail, type ComposePayload } from '../jmap/compose.js';
import {
  fetchConversation,
  fetchEmailBodies,
  fetchSidebarCounts,
  fetchThreadList,
  fetchThreadListDelta,
  mergeConversationEmails,
  type CacheStore,
  type LightweightMember,
  type ThreadListFilter,
} from '../jmap/queries.js';
import { JmapEventStream, type SseStatus } from '../jmap/sse.js';
import { LruCache } from '../utils/lru.js';
import { decodeHashRoute, encodeHashRoute } from '../utils/routing.js';

export type NavTarget =
  | { kind: 'mailbox'; mailboxId: string }
  | { kind: 'starred' }
  | { kind: 'workflow'; status: WorkflowStatus }
  | { kind: 'contact'; email: string; shorthand: string };

export interface ToastState {
  message: string;
  action?: {
    label: string;
    onClick: () => void;
  };
}

export const BODY_CACHE_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB
const MEMBER_CACHE_MAX = 1000;
const PAGE_SIZE = 50;

export function estimateBodyValuesBytes(bodyValues: EmailFull['bodyValues']): number {
  if (!bodyValues) return 0;
  let bytes = 0;
  for (const part of Object.values(bodyValues)) {
    bytes += (part?.value?.length ?? 0) * 2;
  }
  return bytes;
}

/**
 * Map-backed LRU cache bounded by approximate byte size instead of entry count.
 * Re-inserts on get() so MRU entries stay at the tail and LRU entries are evicted from the head.
 */
export class ByteBudgetLruCache<K, V> implements CacheStore<K, V> {
  private readonly map = new Map<K, { value: V; bytes: number }>();
  private currentBytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly sizeOf: (value: V) => number,
  ) {
    if (maxBytes < 1) {
      throw new RangeError('ByteBudgetLruCache maxBytes must be >= 1');
    }
  }

  get size(): number {
    return this.map.size;
  }

  get usedBytes(): number {
    return this.currentBytes;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): this {
    const bytes = Math.max(0, this.sizeOf(value));
    const existing = this.map.get(key);
    if (existing) {
      this.currentBytes -= existing.bytes;
      this.map.delete(key);
    }

    // Do not retain a single entry larger than the entire cache budget
    if (bytes > this.maxBytes) {
      return this;
    }

    while (this.currentBytes + bytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      if (oldest) this.currentBytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }

    this.map.set(key, { value, bytes });
    this.currentBytes += bytes;
    return this;
  }

  delete(key: K): boolean {
    const entry = this.map.get(key);
    if (!entry) return false;
    this.currentBytes -= entry.bytes;
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.currentBytes = 0;
  }
}

export function useMailApp() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [config, setConfig] = useState<ClientConfig | null>(null);
  const [client, setClient] = useState<JmapClient | null>(null);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [identities, setIdentities] = useState<Identity[]>([]);

  const [nav, setNav] = useState<NavTarget | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [onlyAttachments, setOnlyAttachments] = useState(false);

  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [inboxThreadsSnapshot, setInboxThreadsSnapshot] = useState<ThreadSummary[]>([]);
  const [threadsTotal, setThreadsTotal] = useState(0);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(new Set());
  const [focusedIndex, setFocusedIndex] = useState(0);

  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [conversation, setConversation] = useState<EmailFull[]>([]);
  const [conversationLoading, setConversationLoading] = useState(false);
  const [conversationError, setConversationError] = useState<string | null>(null);
  const [expandedEmailIds, setExpandedEmailIds] = useState<Set<string>>(new Set());
  const [loadingBodyIds, setLoadingBodyIds] = useState<Set<string>>(new Set());

  const [pendingPermanentDelete, setPendingPermanentDelete] = useState<string[] | null>(null);
  const [sseStatus, setSseStatus] = useState<SseStatus>('connecting');
  const [toast, setToast] = useState<ToastState | null>(null);
  const [workflowCountByStatus, setWorkflowCountByStatus] = useState<Record<WorkflowStatus, number>>({
    'qz-running': 0,
    'qz-needs-approval': 0,
    'qz-done': 0,
    'qz-error': 0,
  });
  const [draftsCount, setDraftsCount] = useState(0);

  const memberCacheRef = useRef<LruCache<string, LightweightMember>>(new LruCache(MEMBER_CACHE_MAX));
  const bodyCacheRef = useRef<ByteBudgetLruCache<string, EmailFull['bodyValues']>>(
    new ByteBudgetLruCache(BODY_CACHE_MAX_BYTES, estimateBodyValuesBytes),
  );
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // JMAP state tokens for true delta sync
  const mailboxStateRef = useRef<string>('');
  const emailStateRef = useRef<string>('');
  const queryStateRef = useRef<string>('');

  // In-flight request guards (sequence counters + AbortControllers)
  const loadThreadsSeqRef = useRef(0);
  const loadThreadsAbortRef = useRef<AbortController | null>(null);
  const openThreadSeqRef = useRef(0);
  const openThreadAbortRef = useRef<AbortController | null>(null);

  // Refs for latest state inside SSE / hash callbacks without re-subscribing
  const navRef = useRef(nav);
  navRef.current = nav;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const mailboxesRef = useRef(mailboxes);
  mailboxesRef.current = mailboxes;
  const configRef = useRef(config);
  configRef.current = config;
  const clientRef = useRef(client);
  clientRef.current = client;
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const threadsTotalRef = useRef(threadsTotal);
  threadsTotalRef.current = threadsTotal;
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  const expandedEmailIdsRef = useRef(expandedEmailIds);
  expandedEmailIdsRef.current = expandedEmailIds;
  const onlyUnreadRef = useRef(onlyUnread);
  onlyUnreadRef.current = onlyUnread;
  const onlyAttachmentsRef = useRef(onlyAttachments);
  onlyAttachmentsRef.current = onlyAttachments;
  const sseStatusRef = useRef(sseStatus);
  sseStatusRef.current = sseStatus;
  const bootstrappedRef = useRef(false);

  // Clean up timers and in-flight requests on unmount
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      loadThreadsAbortRef.current?.abort();
      openThreadAbortRef.current?.abort();
    };
  }, []);

  const showToast = useCallback((message: string, action?: ToastState['action']) => {
    setToast({ message, action });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), action ? 5500 : 3200);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(null);
  }, []);

  // Derive per-contact unread counts from loaded Inbox threads (preserved across nav switches)
  const unreadCountByContact = useMemo<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    if (!config) return counts;
    const inboxId = mailboxes.find((m) => m.role === 'inbox')?.id;
    const source =
      nav?.kind === 'mailbox' && nav.mailboxId === inboxId && !searchQuery.trim() && !onlyUnread && !onlyAttachments
        ? threads
        : inboxThreadsSnapshot;
    for (const t of source) {
      if (!t.isUnread) continue;
      for (const p of t.participants) {
        const key = p.email.trim().toLowerCase();
        if (key && key !== config.accountEmail.toLowerCase()) {
          counts[key] = (counts[key] ?? 0) + 1;
        }
      }
    }
    return counts;
  }, [config, inboxThreadsSnapshot, mailboxes, nav, onlyAttachments, onlyUnread, searchQuery, threads]);

  const refreshSidebarCounts = useCallback(async (c: JmapClient, mbs: Mailbox[]) => {
    try {
      const counts = await fetchSidebarCounts(c, mbs);
      setWorkflowCountByStatus(counts.workflowCountByStatus);
      setDraftsCount(counts.draftsCount);
    } catch {
      // Keep last known counts on transient error
    }
  }, []);

  const buildFilter = useCallback(
    (target: NavTarget | null, unread: boolean, att: boolean, search = ''): ThreadListFilter => {
      const f: ThreadListFilter = {};
      const trimmedSearch = search.trim();
      if (trimmedSearch) {
        f.searchText = trimmedSearch;
        // When searching from a Contact, Starred, or Workflow view, keep that scope;
        // when searching from a regular mailbox, search across all non-Trash/non-Junk mail.
        if (target?.kind === 'starred') f.onlyStarred = true;
        if (target?.kind === 'workflow') f.workflowStatus = target.status;
        if (target?.kind === 'contact') f.contactEmail = target.email;
      } else {
        if (target?.kind === 'mailbox') f.mailboxId = target.mailboxId;
        if (target?.kind === 'starred') f.onlyStarred = true;
        if (target?.kind === 'workflow') f.workflowStatus = target.status;
        if (target?.kind === 'contact') f.contactEmail = target.email;
      }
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
      search = searchQueryRef.current,
    ) => {
      if (!target && !search.trim()) return;
      loadThreadsAbortRef.current?.abort();
      const controller = new AbortController();
      loadThreadsAbortRef.current = controller;
      const seq = ++loadThreadsSeqRef.current;

      if (!silent) setThreadsLoading(true);
      setThreadsError(null);
      try {
        const res = await fetchThreadList(
          c,
          buildFilter(target, unread, att, search),
          mbs,
          memberCacheRef.current,
          PAGE_SIZE,
          0,
          controller.signal,
        );
        if (seq !== loadThreadsSeqRef.current) return;
        setThreadsError(null);
        setThreads(res.threads);
        setThreadsTotal(res.total);
        if (res.queryState) queryStateRef.current = res.queryState;
        if (res.emailState) emailStateRef.current = res.emailState;

        const inboxId = mbs.find((m) => m.role === 'inbox')?.id;
        if (target?.kind === 'mailbox' && target.mailboxId === inboxId && !unread && !att && !search.trim()) {
          setInboxThreadsSnapshot(res.threads);
        }
      } catch (err) {
        if (isAbortError(err) || seq !== loadThreadsSeqRef.current) return;
        const message = err instanceof Error ? err.message : 'Failed to load messages';
        setThreadsError(message);
        showToast(message);
      } finally {
        if (!silent && seq === loadThreadsSeqRef.current) setThreadsLoading(false);
      }
    },
    [buildFilter, showToast],
  );

  const loadMoreThreads = useCallback(async () => {
    if (!client || loadingMore || threads.length >= threadsTotal) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await fetchThreadList(
        client,
        buildFilter(nav, onlyUnread, onlyAttachments, searchQuery),
        mailboxes,
        memberCacheRef.current,
        PAGE_SIZE,
        threads.length,
      );
      setThreads((prev) => {
        const seen = new Set(prev.map((t) => t.threadId));
        const appended = res.threads.filter((t) => !seen.has(t.threadId));
        return [...prev, ...appended];
      });
      setThreadsTotal(res.total);
      if (res.emailState) emailStateRef.current = res.emailState;
    } catch (err) {
      if (!isAbortError(err)) {
        // Persistent inline error by the Load-more control; a fading toast
        // alone left pagination looking broken with no retry affordance.
        setLoadMoreError(err instanceof Error ? err.message : 'Failed to load more messages');
      }
    } finally {
      setLoadingMore(false);
    }
  }, [buildFilter, client, loadingMore, mailboxes, nav, onlyAttachments, onlyUnread, searchQuery, showToast, threads.length, threadsTotal]);

  const openThreadWithClient = useCallback(
    async (c: JmapClient, threadId: string) => {
      openThreadAbortRef.current?.abort();
      const controller = new AbortController();
      openThreadAbortRef.current = controller;
      const seq = ++openThreadSeqRef.current;

      const switchingThread = activeThreadIdRef.current !== threadId;
      setActiveThreadId(threadId);
      if (switchingThread) setConversation([]);
      setConversationError(null);
      setConversationLoading(true);
      try {
        const { emails, expandedIds } = await fetchConversation(
          c,
          threadId,
          bodyCacheRef.current,
          undefined,
          controller.signal,
        );
        if (seq !== openThreadSeqRef.current) return;
        setConversationError(null);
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
          const unreadSet = new Set(unreadIds);
          setThreads((prev) => prev.map((t) => (t.threadId === threadId ? { ...t, isUnread: false } : t)));
          setConversation((prev) =>
            prev.map((e) => (unreadSet.has(e.id) ? { ...e, keywords: { ...e.keywords, $seen: true } } : e)),
          );
          c.updateEmails(patch).catch(() => {});
        }
      } catch (err) {
        if (isAbortError(err) || seq !== openThreadSeqRef.current) return;
        const message = err instanceof Error ? err.message : 'Failed to open thread';
        setConversationError(message);
        showToast(message);
      } finally {
        if (seq === openThreadSeqRef.current) setConversationLoading(false);
      }
    },
    [showToast],
  );

  const openThread = useCallback(
    async (threadId: string) => {
      if (!client) return;
      await openThreadWithClient(client, threadId);
    },
    [client, openThreadWithClient],
  );

  const retryOpenThread = useCallback(() => {
    const threadId = activeThreadIdRef.current;
    if (threadId) void openThread(threadId);
  }, [openThread]);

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
          prev.map((e) => {
            const bv = bodyCacheRef.current.get(e.id) ?? fetched.get(e.id);
            return bv ? { ...e, bodyValues: bv } : e;
          }),
        );
      } finally {
        setLoadingBodyIds(new Set());
      }
    }
  }, [client, conversation, expandedEmailIds]);

  const refreshMailboxes = useCallback(async (c: JmapClient) => {
    const { mailboxes: mbs, mailboxState } = await c.fetchMailboxes();
    mailboxStateRef.current = mailboxState;
    setMailboxes(mbs);
    return mbs;
  }, []);

  const refreshMailboxesIfSseDisconnected = useCallback(
    async (c: JmapClient) => {
      if (sseStatusRef.current !== 'connected') {
        await refreshMailboxes(c);
      }
    },
    [refreshMailboxes],
  );

  const retryBootstrap = useCallback(() => {
    setError(null);
    setLoading(true);
    setBootAttempt((n) => n + 1);
  }, []);

  // Auto-retry cold-start failure when network comes back online
  useEffect(() => {
    if (!error) return;
    const onOnline = () => retryBootstrap();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [error, retryBootstrap]);

  // Bootstrap on mount (and on retryBootstrap)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const metaBase = document.querySelector('meta[name="qm-base-path"]')?.getAttribute('content');
        const injectedBase = (window as unknown as { __QM_BASE_PATH__?: unknown }).__QM_BASE_PATH__;
        const rawBase =
          metaBase !== null && metaBase !== undefined
            ? metaBase
            : typeof injectedBase === 'string'
              ? injectedBase
              : import.meta.env.BASE_URL;
        const basePath = rawBase === './' ? '' : rawBase.replace(/\/+$/, '');
        const boot = await fetchBootstrap(basePath);
        if (cancelled) return;
        const jmapClient = new JmapClient(boot.session);
        setConfig(boot.config);
        setClient(jmapClient);

        const { mailboxes: mbs, mailboxState, identities: ids } = await jmapClient.fetchMailboxesAndIdentities();
        if (cancelled) return;
        mailboxStateRef.current = mailboxState;
        setMailboxes(mbs);
        setIdentities(ids);

        const decoded = decodeHashRoute(window.location.hash, mbs, boot.config);
        const inbox = mbs.find((m) => m.role === 'inbox') ?? mbs[0];
        const initialNav: NavTarget | null = decoded.nav ?? (inbox ? { kind: 'mailbox', mailboxId: inbox.id } : null);

        bootstrappedRef.current = true;
        refreshSidebarCounts(jmapClient, mbs).catch(() => {});
        if (initialNav) {
          setNav(initialNav);
          await loadThreads(jmapClient, initialNav, mbs, false, false, false, '');
        }
        if (decoded.threadId && !cancelled) {
          await openThreadWithClient(jmapClient, decoded.threadId);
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
  }, [bootAttempt, loadThreads, openThreadWithClient, refreshSidebarCounts]);

  // Sync URL hash whenever nav or activeThreadId changes
  useEffect(() => {
    if (!bootstrappedRef.current || !nav || mailboxes.length === 0) return;
    const nextHash = encodeHashRoute(nav, activeThreadId, mailboxes);
    if (window.location.hash !== nextHash) {
      window.location.hash = nextHash;
    }
  }, [activeThreadId, mailboxes, nav]);

  // Listen to browser Back / Forward / swipe-back via hashchange
  useEffect(() => {
    const onHashChange = () => {
      const c = clientRef.current;
      const cfg = configRef.current;
      const mbs = mailboxesRef.current;
      if (!bootstrappedRef.current || !c || !cfg || mbs.length === 0) return;

      const decoded = decodeHashRoute(window.location.hash, mbs, cfg);
      const curNav = navRef.current;
      const targetNav = decoded.nav ?? curNav;

      const navChanged =
        targetNav &&
        (!curNav ||
          targetNav.kind !== curNav.kind ||
          (targetNav.kind === 'mailbox' && curNav.kind === 'mailbox' && targetNav.mailboxId !== curNav.mailboxId) ||
          (targetNav.kind === 'workflow' && curNav.kind === 'workflow' && targetNav.status !== curNav.status) ||
          (targetNav.kind === 'contact' && curNav.kind === 'contact' && targetNav.email !== curNav.email));

      if (navChanged && targetNav) {
        setNav(targetNav);
        setSelectedThreadIds(new Set());
        setFocusedIndex(0);
        loadThreads(c, targetNav, mbs, onlyUnreadRef.current, onlyAttachmentsRef.current, false, searchQueryRef.current);
      }

      if (decoded.threadId !== activeThreadIdRef.current) {
        if (decoded.threadId) {
          openThreadWithClient(c, decoded.threadId);
        } else {
          setActiveThreadId(null);
        }
      }
    };

    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [loadThreads, openThreadWithClient]);

  // Real-time SSE delta sync
  useEffect(() => {
    if (!client) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingStates: Record<string, string> = {};
    let forceFullResync = false;

    const syncOpenConversation = async (openThreadId: string) => {
      const prevEmails = conversationRef.current;
      const prevIds = new Set(prevEmails.map((e) => e.id));
      const prevExpanded = expandedEmailIdsRef.current;
      const { emails } = await fetchConversation(client, openThreadId, bodyCacheRef.current, prevExpanded);
      if (activeThreadIdRef.current !== openThreadId) return;

      const newlyArrived = emails.filter((e) => !prevIds.has(e.id));
      const unreadNewIds =
        document.visibilityState === 'visible'
          ? newlyArrived.filter((e) => !e.keywords['$seen'] && !isProgressDraft(e)).map((e) => e.id)
          : [];

      if (unreadNewIds.length > 0) {
        const patch: Record<string, Record<string, unknown>> = {};
        for (const id of unreadNewIds) {
          patch[id] = { 'keywords/$seen': true };
          const cached = memberCacheRef.current.get(id);
          if (cached) cached.keywords = { ...cached.keywords, $seen: true };
        }
        const unreadSet = new Set(unreadNewIds);
        const marked = emails.map((e) =>
          unreadSet.has(e.id) ? { ...e, keywords: { ...e.keywords, $seen: true } } : e,
        );
        setConversation((prev) => mergeConversationEmails(prev, marked));
        setThreads((prev) => prev.map((t) => (t.threadId === openThreadId ? { ...t, isUnread: false } : t)));
        client.updateEmails(patch).catch(() => {});
      } else {
        setConversation((prev) => mergeConversationEmails(prev, emails));
      }

      if (newlyArrived.length > 0) {
        setExpandedEmailIds((prev) => {
          const next = new Set(prev);
          for (const email of newlyArrived) {
            next.add(email.id);
          }
          return next;
        });
      }
    };

    const isMembershipEqual = (prevIds: string[], serverIds: string[] | null): boolean => {
      if (!serverIds) return false;
      if (prevIds.length !== serverIds.length) return false;
      for (let i = 0; i < prevIds.length; i++) {
        if (prevIds[i] !== serverIds[i]) return false;
      }
      return true;
    };

    const syncListWithDelta = async (
      mbs: Mailbox[],
      delta: { created: string[]; updated: string[]; destroyed: string[] },
    ) => {
      const target = navRef.current;
      const unread = onlyUnreadRef.current;
      const att = onlyAttachmentsRef.current;
      const search = searchQueryRef.current;
      if (!target && !search.trim()) return;

      const currentQueryState = queryStateRef.current;
      const currentThreads = threadsRef.current;
      if (!currentQueryState || currentThreads.length === 0) {
        await loadThreads(client, target, mbs, unread, att, true, search);
        return;
      }

      const seq = ++loadThreadsSeqRef.current;
      loadThreadsAbortRef.current?.abort();
      const controller = new AbortController();
      loadThreadsAbortRef.current = controller;

      try {
        const windowSize = Math.max(PAGE_SIZE, currentThreads.length);
        const res = await fetchThreadListDelta(
          client,
          buildFilter(target, unread, att, search),
          mbs,
          memberCacheRef.current,
          currentThreads,
          threadsTotalRef.current,
          currentQueryState,
          delta,
          windowSize,
          controller.signal,
        );
        if (seq !== loadThreadsSeqRef.current) return;

        if (res.cannotCalculateChanges) {
          await loadThreads(client, target, mbs, unread, att, true, search);
          return;
        }

        queryStateRef.current = res.queryState;
        if (res.changed) {
          setThreads(res.threads);
          setThreadsTotal(res.total);
          const inboxId = mbs.find((m) => m.role === 'inbox')?.id;
          if (target?.kind === 'mailbox' && target.mailboxId === inboxId && !unread && !att && !search.trim()) {
            setInboxThreadsSnapshot(res.threads);
          }
        }
      } catch (err) {
        if (isAbortError(err) || seq !== loadThreadsSeqRef.current) return;
        await loadThreads(client, target, mbs, unread, att, true, search);
      }
    };

    const flushSync = async () => {
      const states = pendingStates;
      const fullResync = forceFullResync;
      pendingStates = {};
      forceFullResync = false;

      try {
        let mbs = mailboxesRef.current;

        const hasMailboxEvent = fullResync || 'Mailbox' in states;
        if (hasMailboxEvent) {
          const incomingMbState = states.Mailbox;
          if (!fullResync && incomingMbState && incomingMbState === mailboxStateRef.current) {
            // Already synced
          } else if (!fullResync && mailboxStateRef.current) {
            const delta = await client.fetchMailboxChanges(mailboxStateRef.current);
            if (delta.cannotCalculateChanges || delta.hasMoreChanges) {
              mbs = await refreshMailboxes(client);
            } else {
              mailboxStateRef.current = delta.newState;
              if (delta.created.length > 0 || delta.updated.length > 0 || delta.destroyed.length > 0) {
                mbs = applyMailboxDelta(mbs, delta);
                setMailboxes(mbs);
              }
            }
          } else {
            mbs = await refreshMailboxes(client);
          }
        }

        const hasEmailEvent = fullResync || 'Email' in states || 'Thread' in states;
        if (hasEmailEvent) {
          const incomingEmailState = states.Email;
          if (!fullResync && incomingEmailState && incomingEmailState === emailStateRef.current && !('Thread' in states)) {
            return;
          }

          const tasks: Promise<unknown>[] = [refreshSidebarCounts(client, mbs)];
          const openThreadId = activeThreadIdRef.current;

          if (!fullResync && emailStateRef.current) {
            const delta = await client.fetchEmailChanges(emailStateRef.current);
            if (delta.cannotCalculateChanges || delta.hasMoreChanges) {
              memberCacheRef.current.clear();
              tasks.push(
                loadThreads(
                  client,
                  navRef.current,
                  mbs,
                  onlyUnreadRef.current,
                  onlyAttachmentsRef.current,
                  true,
                  searchQueryRef.current,
                ),
              );
              if (openThreadId) {
                tasks.push(syncOpenConversation(openThreadId));
              }
            } else {
              emailStateRef.current = delta.newState;
              for (const id of delta.updated) {
                memberCacheRef.current.delete(id);
              }
              for (const id of delta.destroyed) {
                memberCacheRef.current.delete(id);
                bodyCacheRef.current.delete(id);
              }
              const anyChange =
                delta.created.length > 0 || delta.updated.length > 0 || delta.destroyed.length > 0;
              if (anyChange) {
                tasks.push(syncListWithDelta(mbs, delta));
              }

              if (openThreadId) {
                const prevIds = conversationRef.current.map((e) => e.id);
                const openIds = new Set(prevIds);
                const directTouch =
                  delta.updated.some((id) => openIds.has(id)) ||
                  delta.destroyed.some((id) => openIds.has(id));
                if (directTouch) {
                  tasks.push(syncOpenConversation(openThreadId));
                } else if (delta.created.length > 0) {
                  // Only reload the full conversation if Thread/get shows membership changed
                  tasks.push(
                    (async () => {
                      const serverEmailIds = await client.fetchThreadEmailIds(openThreadId);
                      if (activeThreadIdRef.current !== openThreadId) return;
                      if (!isMembershipEqual(prevIds, serverEmailIds)) {
                        await syncOpenConversation(openThreadId);
                      }
                    })(),
                  );
                }
              }
            }
          } else {
            memberCacheRef.current.clear();
            tasks.push(
              loadThreads(
                client,
                navRef.current,
                mbs,
                onlyUnreadRef.current,
                onlyAttachmentsRef.current,
                true,
                searchQueryRef.current,
              ),
            );
            if (openThreadId) {
              tasks.push(syncOpenConversation(openThreadId));
            }
          }

          await Promise.all(tasks);
        } else if (hasMailboxEvent) {
          await refreshSidebarCounts(client, mbs);
        }
      } catch {
        // Silent background sync error
      }
    };

    const scheduleSync = (states: Record<string, string>, isFullResync = false) => {
      if (isFullResync) {
        forceFullResync = true;
      } else {
        Object.assign(pendingStates, states);
      }
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(flushSync, 250);
    };

    const stream = new JmapEventStream(client.buildEventSourceUrl(), client.accountId, {
      onStateChange: (changedStates) => scheduleSync(changedStates, false),
      onResyncNeeded: () => scheduleSync({}, true),
      onStatusChange: setSseStatus,
    });
    stream.start();

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      stream.stop();
    };
  }, [buildFilter, client, loadThreads, refreshMailboxes, refreshSidebarCounts]);

  // Reload list when nav or filter pills or search change
  const navigateTo = useCallback(
    (target: NavTarget) => {
      setNav(target);
      setSearchQuery('');
      setActiveThreadId(null);
      setSelectedThreadIds(new Set());
      setFocusedIndex(0);
      if (client) {
        loadThreads(client, target, mailboxes, onlyUnread, onlyAttachments, false, '');
      }
    },
    [client, loadThreads, mailboxes, onlyUnread, onlyAttachments],
  );

  const runSearch = useCallback(
    (query: string) => {
      setSearchQuery(query);
      setActiveThreadId(null);
      setSelectedThreadIds(new Set());
      setFocusedIndex(0);
      if (client) {
        loadThreads(client, navRef.current, mailboxesRef.current, onlyUnreadRef.current, onlyAttachmentsRef.current, false, query);
      }
    },
    [client, loadThreads],
  );

  const toggleUnreadFilter = useCallback(() => {
    const next = !onlyUnread;
    setOnlyUnread(next);
    if (client && nav) loadThreads(client, nav, mailboxes, next, onlyAttachments, false, searchQuery);
  }, [client, loadThreads, mailboxes, nav, onlyAttachments, onlyUnread, searchQuery]);

  const toggleAttachmentsFilter = useCallback(() => {
    const next = !onlyAttachments;
    setOnlyAttachments(next);
    if (client && nav) loadThreads(client, nav, mailboxes, onlyUnread, next, false, searchQuery);
  }, [client, loadThreads, mailboxes, nav, onlyAttachments, onlyUnread, searchQuery]);

  const clearFilters = useCallback(() => {
    if (!onlyUnread && !onlyAttachments) return;
    setOnlyUnread(false);
    setOnlyAttachments(false);
    if (client && nav) loadThreads(client, nav, mailboxes, false, false, false, searchQuery);
  }, [client, loadThreads, mailboxes, nav, onlyAttachments, onlyUnread, searchQuery]);

  const manualRefresh = useCallback(async () => {
    if (!client) return;
    memberCacheRef.current.clear();
    const mbs = await refreshMailboxes(client);
    await Promise.all([
      loadThreads(client, navRef.current, mbs, onlyUnreadRef.current, onlyAttachmentsRef.current, false, searchQueryRef.current),
      refreshSidebarCounts(client, mbs),
    ]);
    if (activeThreadIdRef.current) {
      const { emails } = await fetchConversation(
        client,
        activeThreadIdRef.current,
        bodyCacheRef.current,
        expandedEmailIdsRef.current,
      );
      setConversation((prev) => mergeConversationEmails(prev, emails));
    }
  }, [client, loadThreads, refreshMailboxes, refreshSidebarCounts]);

  // Snapshot previous mailboxIds per email for Undo support
  const snapshotMailboxes = useCallback(
    (targets: ThreadSummary[]): Record<string, Record<string, boolean>> => {
      const snapshot: Record<string, Record<string, boolean>> = {};
      for (const t of targets) {
        for (const eid of t.emailIds) {
          const cached = memberCacheRef.current.get(eid);
          const prevMbs = cached?.mailboxIds ?? t.mailboxIds;
          if (Object.keys(prevMbs).length > 0) {
            snapshot[eid] = { ...prevMbs };
          }
        }
      }
      return snapshot;
    },
    [],
  );

  const restorePreviousMailboxes = useCallback(
    async (snapshot: Record<string, Record<string, boolean>>) => {
      const c = clientRef.current;
      if (!c || Object.keys(snapshot).length === 0) return;
      const patch: Record<string, Record<string, unknown>> = {};
      for (const [eid, mbIds] of Object.entries(snapshot)) {
        patch[eid] = { mailboxIds: mbIds };
      }
      try {
        await c.updateEmails(patch);
        dismissToast();
        showToast('Action undone');
        await manualRefresh();
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to undo');
      }
    },
    [dismissToast, manualRefresh, showToast],
  );

  // --- Optimistic Thread & Email Mutations ---
  const mutateThreadsRead = useCallback(
    async (threadIds: string[], markRead: boolean) => {
      if (!client || threadIds.length === 0) return;
      const idSet = new Set(threadIds);
      const targets = threads.filter((t) => idSet.has(t.threadId));
      const patch: Record<string, Record<string, unknown>> = {};
      for (const t of targets) {
        for (const eid of t.emailIds) {
          patch[eid] = { 'keywords/$seen': markRead ? true : null };
          const m = memberCacheRef.current.get(eid);
          if (m) m.keywords = { ...m.keywords, $seen: markRead };
        }
      }
      setThreads((prev) =>
        prev.map((t) => (idSet.has(t.threadId) ? { ...t, isUnread: !markRead } : t)),
      );
      try {
        await client.updateEmails(patch);
        await refreshMailboxesIfSseDisconnected(client);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update read state');
        manualRefresh();
      }
    },
    [client, manualRefresh, refreshMailboxesIfSseDisconnected, showToast, threads],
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

  const setThreadWorkflowStatus = useCallback(
    async (threadId: string, nextStatus: WorkflowStatus | null) => {
      if (!client) return;
      const t = threads.find((x) => x.threadId === threadId);
      const emailIds =
        t?.emailIds ?? (activeThreadId === threadId ? conversation.map((e) => e.id) : []);
      const targetEmailId =
        t?.representativeEmailId ??
        (activeThreadId === threadId ? conversation[conversation.length - 1]?.id : undefined);
      if (emailIds.length === 0 || !targetEmailId) return;

      const patch = buildWorkflowKeywordPatch(emailIds, targetEmailId, nextStatus);
      for (const eid of emailIds) {
        const cached = memberCacheRef.current.get(eid);
        if (cached) {
          cached.keywords = applyWorkflowStatusToKeywords(
            cached.keywords,
            eid === targetEmailId ? nextStatus : null,
          );
        }
      }

      const viewingMismatchedWorkflow = nav?.kind === 'workflow' && nav.status !== nextStatus;
      setThreads((prev) =>
        viewingMismatchedWorkflow
          ? prev.filter((x) => x.threadId !== threadId)
          : prev.map((x) => (x.threadId === threadId ? { ...x, workflowStatus: nextStatus } : x)),
      );
      setInboxThreadsSnapshot((prev) =>
        prev.map((x) => (x.threadId === threadId ? { ...x, workflowStatus: nextStatus } : x)),
      );
      if (activeThreadId === threadId) {
        setConversation((prev) =>
          prev.map((e) => ({
            ...e,
            keywords: applyWorkflowStatusToKeywords(
              e.keywords,
              e.id === targetEmailId ? nextStatus : null,
            ),
          })),
        );
      }

      try {
        await client.updateEmails(patch);
        showToast(
          nextStatus ? `Status set to ${WORKFLOW_STATUS_META[nextStatus].label}` : 'Workflow status cleared',
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to update workflow status');
        manualRefresh();
      }
    },
    [activeThreadId, client, conversation, manualRefresh, nav, showToast, threads],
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

      const idSet = new Set(threadIds);
      const targets = threads.filter((t) => idSet.has(t.threadId));
      const undoSnapshot = snapshotMailboxes(targets);
      const patch: Record<string, Record<string, unknown>> = {};
      for (const t of targets) {
        for (const eid of t.emailIds) {
          const updateObj: Record<string, unknown> = {
            [`mailboxIds/${archiveMb.id}`]: true,
            'keywords/qz-done': null,
            'keywords/qz-error': null,
          };
          if (inboxMb) updateObj[`mailboxIds/${inboxMb.id}`] = null;
          patch[eid] = updateObj;
        }
      }

      setThreads((prev) => prev.filter((t) => !idSet.has(t.threadId)));
      setSelectedThreadIds(new Set());
      if (activeThreadId && idSet.has(activeThreadId)) setActiveThreadId(null);
      showToast(
        threadIds.length === 1 ? 'Conversation archived' : `${threadIds.length} conversations archived`,
        Object.keys(undoSnapshot).length > 0
          ? { label: 'Undo', onClick: () => restorePreviousMailboxes(undoSnapshot) }
          : undefined,
      );

      try {
        await client.updateEmails(patch);
        await refreshMailboxesIfSseDisconnected(client);
        refreshSidebarCounts(client, mailboxes).catch(() => {});
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to archive');
        manualRefresh();
      }
    },
    [
      activeThreadId,
      client,
      mailboxes,
      manualRefresh,
      refreshMailboxesIfSseDisconnected,
      refreshSidebarCounts,
      restorePreviousMailboxes,
      showToast,
      snapshotMailboxes,
      threads,
    ],
  );

  const moveThreadsToInbox = useCallback(
    async (threadIds: string[]) => {
      if (!client || threadIds.length === 0) return;
      const inboxMb = mailboxes.find((m) => m.role === 'inbox');
      if (!inboxMb) {
        showToast('No Inbox mailbox found');
        return;
      }

      const idSet = new Set(threadIds);
      const targets = threads.filter((t) => idSet.has(t.threadId));
      const undoSnapshot = snapshotMailboxes(targets);
      const patch: Record<string, Record<string, unknown>> = {};
      for (const t of targets) {
        for (const eid of t.emailIds) {
          patch[eid] = { mailboxIds: { [inboxMb.id]: true } };
        }
      }

      setThreads((prev) => prev.filter((t) => !idSet.has(t.threadId)));
      setSelectedThreadIds(new Set());
      if (activeThreadId && idSet.has(activeThreadId)) setActiveThreadId(null);
      showToast(
        threadIds.length === 1 ? 'Moved to Inbox' : `${threadIds.length} moved to Inbox`,
        Object.keys(undoSnapshot).length > 0
          ? { label: 'Undo', onClick: () => restorePreviousMailboxes(undoSnapshot) }
          : undefined,
      );

      try {
        await client.updateEmails(patch);
        await refreshMailboxesIfSseDisconnected(client);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to move to Inbox');
        manualRefresh();
      }
    },
    [
      activeThreadId,
      client,
      mailboxes,
      manualRefresh,
      refreshMailboxesIfSseDisconnected,
      restorePreviousMailboxes,
      showToast,
      snapshotMailboxes,
      threads,
    ],
  );

  const executePermanentDelete = useCallback(
    async (threadIds: string[]) => {
      if (!client || threadIds.length === 0) return;
      const idSet = new Set(threadIds);
      const targets = threads.filter((t) => idSet.has(t.threadId));
      const allEmailIds =
        targets.length > 0
          ? targets.flatMap((t) => t.emailIds)
          : activeThreadId && idSet.has(activeThreadId)
            ? conversation.map((e) => e.id)
            : [];

      setPendingPermanentDelete(null);
      setThreads((prev) => prev.filter((t) => !idSet.has(t.threadId)));
      setSelectedThreadIds(new Set());
      if (activeThreadId && idSet.has(activeThreadId)) setActiveThreadId(null);

      try {
        if (allEmailIds.length > 0) {
          await client.updateEmails({}, allEmailIds);
        }
        showToast('Deleted permanently');
        await refreshMailboxesIfSseDisconnected(client);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to delete');
        manualRefresh();
      }
    },
    [activeThreadId, client, conversation, manualRefresh, refreshMailboxesIfSseDisconnected, showToast, threads],
  );

  const trashThreads = useCallback(
    async (threadIds: string[]) => {
      if (!client || threadIds.length === 0) return;
      const trashMb = mailboxes.find((m) => m.role === 'trash');
      const inTrash = nav?.kind === 'mailbox' && trashMb && nav.mailboxId === trashMb.id;

      // Require explicit user confirmation before irreversible permanent delete
      if (inTrash || !trashMb) {
        setPendingPermanentDelete(threadIds);
        return;
      }

      const idSet = new Set(threadIds);
      const targets = threads.filter((t) => idSet.has(t.threadId));
      const undoSnapshot = snapshotMailboxes(targets);
      const allEmailIds =
        targets.length > 0
          ? targets.flatMap((t) => t.emailIds)
          : activeThreadId && idSet.has(activeThreadId)
            ? conversation.map((e) => e.id)
            : [];

      setThreads((prev) => prev.filter((t) => !idSet.has(t.threadId)));
      setSelectedThreadIds(new Set());
      if (activeThreadId && idSet.has(activeThreadId)) setActiveThreadId(null);

      try {
        if (allEmailIds.length > 0) {
          const patch: Record<string, Record<string, unknown>> = {};
          for (const eid of allEmailIds) {
            patch[eid] = { mailboxIds: { [trashMb.id]: true } };
          }
          await client.updateEmails(patch);
        }
        showToast(
          threadIds.length === 1 ? 'Moved to Trash' : `${threadIds.length} moved to Trash`,
          Object.keys(undoSnapshot).length > 0
            ? { label: 'Undo', onClick: () => restorePreviousMailboxes(undoSnapshot) }
            : undefined,
        );
        await refreshMailboxesIfSseDisconnected(client);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to delete');
        manualRefresh();
      }
    },
    [
      activeThreadId,
      client,
      conversation,
      mailboxes,
      manualRefresh,
      nav,
      refreshMailboxesIfSseDisconnected,
      restorePreviousMailboxes,
      showToast,
      snapshotMailboxes,
      threads,
    ],
  );

  const confirmPermanentDelete = useCallback(() => {
    if (pendingPermanentDelete) {
      executePermanentDelete(pendingPermanentDelete);
    }
  }, [executePermanentDelete, pendingPermanentDelete]);

  const cancelPermanentDelete = useCallback(() => {
    setPendingPermanentDelete(null);
  }, []);

  const handleSendEmail = useCallback(
    async (payload: ComposePayload) => {
      if (!client || !config) throw new Error('Not connected');
      await sendEmail(client, mailboxes, identities, config.accountEmail, payload);
      showToast('Message sent');
      if (activeThreadId) {
        const { emails } = await fetchConversation(
          client,
          activeThreadId,
          bodyCacheRef.current,
          expandedEmailIdsRef.current,
        );
        setConversation(emails);
        const latest = emails[emails.length - 1];
        if (latest) {
          setExpandedEmailIds((prev) => new Set(prev).add(latest.id));
        }
      }
      refreshMailboxesIfSseDisconnected(client).catch(() => {});
    },
    [activeThreadId, client, config, identities, mailboxes, refreshMailboxesIfSseDisconnected, showToast],
  );

  const handleSaveDraft = useCallback(
    async (payload: ComposePayload): Promise<string> => {
      if (!client || !config) throw new Error('Not connected');
      const draftId = await saveDraft(client, mailboxes, identities, config.accountEmail, payload);
      if (sseStatusRef.current !== 'connected') {
        refreshMailboxes(client).catch(() => {});
        refreshSidebarCounts(client, mailboxes).catch(() => {});
      }
      return draftId;
    },
    [client, config, identities, mailboxes, refreshMailboxes, refreshSidebarCounts],
  );

  const handleDiscardDraft = useCallback(
    async (draftId: string): Promise<void> => {
      if (!client) throw new Error('Not connected');
      setConversation((prev) => prev.filter((e) => e.id !== draftId));
      await client.updateEmails({}, [draftId]);
      refreshMailboxesIfSseDisconnected(client).catch(() => {});
      refreshSidebarCounts(client, mailboxes).catch(() => {});
    },
    [client, mailboxes, refreshMailboxesIfSseDisconnected, refreshSidebarCounts],
  );

  const threadListState = useMemo(
    () => ({
      threads,
      inboxThreads: inboxThreadsSnapshot,
      threadsTotal,
      threadsLoading,
      threadsError,
      loadMoreError,
      loadingMore,
    }),
    [inboxThreadsSnapshot, loadMoreError, loadingMore, threads, threadsError, threadsLoading, threadsTotal],
  );

  const conversationState = useMemo(
    () => ({
      activeThreadId,
      conversation,
      conversationLoading,
      conversationError,
      expandedEmailIds,
      loadingBodyIds,
    }),
    [activeThreadId, conversation, conversationError, conversationLoading, expandedEmailIds, loadingBodyIds],
  );

  const sidebarState = useMemo(
    () => ({
      unreadCountByContact,
      workflowCountByStatus,
      draftsCount,
    }),
    [draftsCount, unreadCountByContact, workflowCountByStatus],
  );

  const actions = useMemo(
    () => ({
      retryBootstrap,
      runSearch,
      loadMoreThreads,
      setSelectedThreadIds,
      setFocusedIndex,
      setActiveThreadId,
      retryOpenThread,
      confirmPermanentDelete,
      cancelPermanentDelete,
      showToast,
      dismissToast,
      navigateTo,
      toggleUnreadFilter,
      toggleAttachmentsFilter,
      clearFilters,
      manualRefresh,
      openThread,
      toggleExpandMessage,
      loadFullMessageBody,
      expandOrCollapseAll,
      mutateThreadsRead,
      toggleStarThread,
      toggleStarMessage,
      setThreadWorkflowStatus,
      archiveThreads,
      moveThreadsToInbox,
      trashThreads,
      handleSendEmail,
      handleSaveDraft,
      handleDiscardDraft,
    }),
    [
      archiveThreads,
      cancelPermanentDelete,
      clearFilters,
      confirmPermanentDelete,
      dismissToast,
      expandOrCollapseAll,
      handleDiscardDraft,
      handleSaveDraft,
      handleSendEmail,
      loadFullMessageBody,
      loadMoreThreads,
      manualRefresh,
      moveThreadsToInbox,
      mutateThreadsRead,
      navigateTo,
      openThread,
      retryBootstrap,
      retryOpenThread,
      runSearch,
      setThreadWorkflowStatus,
      showToast,
      toggleAttachmentsFilter,
      toggleExpandMessage,
      toggleStarMessage,
      toggleStarThread,
      toggleUnreadFilter,
      trashThreads,
    ],
  );

  return useMemo(
    () => ({
      loading,
      error,
      config,
      client,
      mailboxes,
      identities,
      nav,
      searchQuery,
      onlyUnread,
      onlyAttachments,
      ...threadListState,
      ...sidebarState,
      selectedThreadIds,
      focusedIndex,
      ...conversationState,
      pendingPermanentDelete,
      sseStatus,
      toast,
      ...actions,
    }),
    [
      actions,
      client,
      config,
      conversationState,
      error,
      focusedIndex,
      identities,
      loading,
      mailboxes,
      nav,
      onlyAttachments,
      onlyUnread,
      pendingPermanentDelete,
      searchQuery,
      selectedThreadIds,
      sidebarState,
      sseStatus,
      threadListState,
      toast,
    ],
  );
}
