import type {
  EmailAddress,
  EmailFull,
  EmailMetadata,
  Mailbox,
  Thread,
  ThreadSummary,
} from '../../shared/jmap-types.js';
import { isProgressDraft, PROGRESS_DRAFT_KEYWORD } from '../../shared/progress.js';
import {
  extractWorkflowStatus,
  WORKFLOW_STATUSES,
  type WorkflowStatus,
} from '../../shared/workflow.js';
import type { JmapClient } from './client.js';

export interface CacheStore<K, V> {
  has(key: K): boolean;
  get(key: K): V | undefined;
  set(key: K, value: V): unknown;
  delete(key: K): boolean;
  clear(): void;
}

export interface LightweightMember {
  id: string;
  threadId: string;
  from?: EmailAddress[] | null;
  to?: EmailAddress[] | null;
  receivedAt?: string;
  keywords: Record<string, boolean>;
  mailboxIds: Record<string, boolean>;
  hasAttachment: boolean;
}

export interface ThreadListFilter {
  mailboxId?: string;
  excludeProgressDrafts?: boolean;
  onlyStarred?: boolean;
  workflowStatus?: WorkflowStatus;
  onlyUnread?: boolean;
  onlyAttachments?: boolean;
  fromEmail?: string;
  contactEmail?: string;
  searchText?: string;
}

export interface SidebarCounts {
  workflowCountByStatus: Record<WorkflowStatus, number>;
  draftsCount: number;
}

export interface ThreadListResult {
  threads: ThreadSummary[];
  total: number;
  queryState: string;
  emailState: string;
}

const LIST_EMAIL_PROPS = [
  'id',
  'threadId',
  'from',
  'to',
  'subject',
  'preview',
  'receivedAt',
  'keywords',
  'mailboxIds',
  'hasAttachment',
];

const MEMBER_SUMMARY_PROPS = [
  'id',
  'threadId',
  'from',
  'to',
  'receivedAt',
  'keywords',
  'mailboxIds',
  'hasAttachment',
];

const CONVERSATION_META_PROPS = [
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  'sentAt',
  'messageId',
  'inReplyTo',
  'references',
  'from',
  'to',
  'cc',
  'bcc',
  'replyTo',
  'subject',
  'preview',
  'hasAttachment',
  'textBody',
  'htmlBody',
  'attachments',
];

export function buildJmapFilter(filter: ThreadListFilter, excludedMailboxIds: string[]): Record<string, unknown> {
  const conditions: Record<string, unknown>[] = [];
  if (filter.mailboxId) conditions.push({ inMailbox: filter.mailboxId });
  if (filter.excludeProgressDrafts) conditions.push({ notKeyword: PROGRESS_DRAFT_KEYWORD });
  if (filter.onlyStarred) conditions.push({ hasKeyword: '$flagged' });
  if (filter.workflowStatus) conditions.push({ hasKeyword: filter.workflowStatus });
  if (filter.onlyUnread) conditions.push({ notKeyword: '$seen' });
  if (filter.onlyAttachments) conditions.push({ hasAttachment: true });
  if (filter.contactEmail) {
    conditions.push({
      operator: 'OR',
      conditions: [{ from: filter.contactEmail }, { to: filter.contactEmail }],
    });
  } else if (filter.fromEmail) {
    conditions.push({ from: filter.fromEmail });
  }
  if (filter.searchText?.trim()) {
    conditions.push({ text: filter.searchText.trim() });
  }

  // When not explicitly viewing a mailbox (e.g. Starred, Contact, or Search view), exclude Trash & Junk
  if (!filter.mailboxId && excludedMailboxIds.length > 0) {
    conditions.push({
      operator: 'NOT',
      conditions: excludedMailboxIds.map((id) => ({ inMailbox: id })),
    });
  }

  if (conditions.length === 0) return {};
  if (conditions.length === 1) return conditions[0]!;
  return { operator: 'AND', conditions };
}

/**
 * Aggregates thread-level participants, counts, unread, and starred state
 * while excluding Trash/Junk messages unless currently viewing Trash/Junk.
 */
export function buildThreadSummary(
  rep: EmailMetadata,
  thread: Thread | undefined,
  memberById: Pick<CacheStore<string, LightweightMember>, 'get'>,
  excludedMailboxIds: Set<string>,
): ThreadSummary {
  const allIds = thread?.emailIds ?? [rep.id];
  const visibleMembers: LightweightMember[] = [];

  for (const id of allIds) {
    const member = memberById.get(id);
    if (!member) continue;
    const isExcluded = Object.keys(member.mailboxIds).some((mbId) => excludedMailboxIds.has(mbId));
    if (isExcluded) continue;
    visibleMembers.push(member);
  }

  if (visibleMembers.length === 0) {
    visibleMembers.push({
      id: rep.id,
      threadId: rep.threadId,
      from: rep.from,
      to: rep.to,
      receivedAt: rep.receivedAt,
      keywords: rep.keywords,
      mailboxIds: rep.mailboxIds,
      hasAttachment: rep.hasAttachment,
    });
  }

  const participants: EmailAddress[] = [];
  const seenEmails = new Set<string>();
  let isUnread = false;
  let isStarred = false;
  let hasAttachment = false;
  const mergedMailboxes: Record<string, boolean> = {};
  let latestNonDraft: LightweightMember | undefined;
  let latestNonDraftTime = -Infinity;

  for (const m of visibleMembers) {
    if (!m.keywords['$seen']) isUnread = true;
    if (m.keywords['$flagged']) isStarred = true;
    if (m.hasAttachment) hasAttachment = true;
    for (const mbId of Object.keys(m.mailboxIds)) {
      if (m.mailboxIds[mbId]) mergedMailboxes[mbId] = true;
    }
    const sender = m.from?.[0];
    if (sender?.email) {
      const key = sender.email.toLowerCase();
      if (!seenEmails.has(key)) {
        seenEmails.add(key);
        participants.push(sender);
      }
    }
    if (!m.keywords['$draft']) {
      const parsedTime = m.receivedAt ? Date.parse(m.receivedAt) : Number.NaN;
      if (Number.isFinite(parsedTime)) {
        if (parsedTime >= latestNonDraftTime) {
          latestNonDraftTime = parsedTime;
          latestNonDraft = m;
        }
      } else if (!Number.isFinite(latestNonDraftTime)) {
        // Fallback to Thread.emailIds chronological order (oldest -> newest)
        latestNonDraft = m;
      }
    }
  }

  return {
    threadId: rep.threadId,
    representativeEmailId: rep.id,
    emailIds: visibleMembers.map((m) => m.id),
    visibleEmailCount: visibleMembers.length,
    subject: rep.subject?.trim() || '(no subject)',
    preview: rep.preview || '',
    receivedAt: rep.receivedAt,
    participants,
    latestFrom: latestNonDraft?.from,
    latestTo: latestNonDraft?.to,
    isUnread,
    isStarred,
    hasAttachment,
    hasProgressDraft: visibleMembers.some((m) => isProgressDraft(m)),
    mailboxIds: mergedMailboxes,
    workflowStatus: extractWorkflowStatus(visibleMembers),
  };
}

export async function fetchThreadList(
  client: JmapClient,
  filter: ThreadListFilter,
  mailboxes: Mailbox[],
  memberCache: CacheStore<string, LightweightMember>,
  limit = 50,
  position = 0,
  signal?: AbortSignal,
): Promise<ThreadListResult> {
  const trashId = mailboxes.find((m) => m.role === 'trash')?.id;
  const junkId = mailboxes.find((m) => m.role === 'junk')?.id;
  const draftsId = mailboxes.find((m) => m.role === 'drafts')?.id;
  const viewingTrashOrJunk =
    (filter.mailboxId && (filter.mailboxId === trashId || filter.mailboxId === junkId)) || false;
  const effectiveFilter: ThreadListFilter =
    draftsId && filter.mailboxId === draftsId
      ? { ...filter, excludeProgressDrafts: true }
      : filter;

  const excludedIds = viewingTrashOrJunk ? [] : [trashId, junkId].filter((id): id is string => Boolean(id));
  const excludedSet = new Set(excludedIds);

  const jmapFilter = buildJmapFilter(effectiveFilter, excludedIds);

  // Roundtrip 1: Email/query -> Email/get (50 reps) -> Thread/get (50 threads)
  const res = await client.call(
    [
      [
        'Email/query',
        {
          accountId: client.accountId,
          filter: jmapFilter,
          sort: [{ property: 'receivedAt', isAscending: false }],
          collapseThreads: true,
          position,
          limit,
          calculateTotal: true,
        },
        'q',
      ],
      [
        'Email/get',
        {
          accountId: client.accountId,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: LIST_EMAIL_PROPS,
        },
        'e',
      ],
      [
        'Thread/get',
        {
          accountId: client.accountId,
          '#ids': { resultOf: 'e', name: 'Email/get', path: '/list/*/threadId' },
        },
        't',
      ],
    ],
    undefined,
    signal,
  );

  const qResp = res.methodResponses.find((r) => r[2] === 'q')?.[1] as
    | { ids?: string[]; total?: number; queryState?: string }
    | undefined;
  const eResp = res.methodResponses.find((r) => r[2] === 'e')?.[1] as
    | { list?: EmailMetadata[]; state?: string }
    | undefined;
  const tResp = res.methodResponses.find((r) => r[2] === 't')?.[1] as { list?: Thread[] } | undefined;

  const orderedIds = qResp?.ids ?? [];
  const emailById = new Map<string, EmailMetadata>();
  for (const email of eResp?.list ?? []) {
    emailById.set(email.id, email);
    memberCache.set(email.id, {
      id: email.id,
      threadId: email.threadId,
      from: email.from,
      to: email.to,
      receivedAt: email.receivedAt,
      keywords: email.keywords,
      mailboxIds: email.mailboxIds,
      hasAttachment: email.hasAttachment,
    });
  }

  const threadById = new Map<string, Thread>();
  const missingSet = new Set<string>();
  for (const thread of tResp?.list ?? []) {
    threadById.set(thread.id, thread);
    for (const eid of thread.emailIds) {
      if (!memberCache.has(eid)) {
        missingSet.add(eid);
      }
    }
  }

  // Roundtrip 2: batch all missing thread member chunks into a single JMAP request
  const missingMemberIds = [...missingSet];
  if (missingMemberIds.length > 0) {
    const chunkSize = Math.max(1, client.maxObjectsInGet);
    const memberCalls: [string, Record<string, unknown>, string][] = [];
    for (let i = 0; i < missingMemberIds.length; i += chunkSize) {
      const chunk = missingMemberIds.slice(i, i + chunkSize);
      memberCalls.push([
        'Email/get',
        {
          accountId: client.accountId,
          ids: chunk,
          properties: MEMBER_SUMMARY_PROPS,
        },
        `m${memberCalls.length}`,
      ]);
    }
    const mRes = await client.call(memberCalls, undefined, signal);
    for (const [, payload] of mRes.methodResponses) {
      const list = (payload as { list?: LightweightMember[] } | undefined)?.list ?? [];
      for (const m of list) {
        memberCache.set(m.id, m);
      }
    }
  }

  const threads: ThreadSummary[] = [];
  for (const repId of orderedIds) {
    const rep = emailById.get(repId);
    if (!rep) continue;
    const thread = threadById.get(rep.threadId);
    threads.push(buildThreadSummary(rep, thread, memberCache, excludedSet));
  }

  return {
    threads,
    total: qResp?.total ?? threads.length,
    queryState: qResp?.queryState ?? '',
    emailState: eResp?.state ?? '',
  };
}

/**
 * Fetches metadata for all messages in a thread (cheap ~1KB/msg),
 * then fetches bodyValues ONLY for initially expanded messages (latest + unread).
 */
export async function fetchConversation(
  client: JmapClient,
  threadId: string,
  bodyCache: CacheStore<string, EmailFull['bodyValues']>,
  extraExpandIds?: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{ emails: EmailFull[]; expandedIds: Set<string> }> {
  const res = await client.call(
    [
      ['Thread/get', { accountId: client.accountId, ids: [threadId] }, 't'],
      [
        'Email/get',
        {
          accountId: client.accountId,
          '#ids': { resultOf: 't', name: 'Thread/get', path: '/list/*/emailIds' },
          properties: CONVERSATION_META_PROPS,
        },
        'e',
      ],
    ],
    undefined,
    signal,
  );

  const tList = (res.methodResponses.find((r) => r[2] === 't')?.[1] as { list?: Thread[] } | undefined)?.list ?? [];
  const eList = (res.methodResponses.find((r) => r[2] === 'e')?.[1] as { list?: EmailFull[] } | undefined)?.list ?? [];

  const order = tList[0]?.emailIds ?? eList.map((e) => e.id);
  const byId = new Map(eList.map((e) => [e.id, e]));
  const ordered = order.map((id) => byId.get(id)).filter((e): e is EmailFull => Boolean(e));

  // Expand unread messages, live progress drafts, the latest message, and any preserved expanded IDs
  const expandedIds = new Set<string>();
  for (const email of ordered) {
    if (!email.keywords['$seen'] || isProgressDraft(email) || extraExpandIds?.has(email.id)) {
      expandedIds.add(email.id);
    }
  }
  const latest = ordered[ordered.length - 1];
  if (latest) expandedIds.add(latest.id);

  // Fetch bodies only for expanded messages not already cached
  const idsToFetch = [...expandedIds].filter((id) => !bodyCache.has(id));
  if (idsToFetch.length > 0) {
    const fetched = await fetchEmailBodies(client, idsToFetch, undefined, signal);
    for (const [id, bv] of fetched) {
      bodyCache.set(id, bv);
    }
  }

  const hydrated = ordered.map((email) => ({
    ...email,
    bodyValues: bodyCache.get(email.id),
  }));

  return { emails: hydrated, expandedIds };
}

export async function fetchEmailBodies(
  client: JmapClient,
  emailIds: string[],
  maxBodyValueBytes = 524_288,
  signal?: AbortSignal,
): Promise<Map<string, EmailFull['bodyValues']>> {
  const result = new Map<string, EmailFull['bodyValues']>();
  if (emailIds.length === 0) return result;

  const res = await client.call(
    [
      [
        'Email/get',
        {
          accountId: client.accountId,
          ids: emailIds,
          properties: ['id', 'bodyValues'],
          fetchHTMLBodyValues: true,
          fetchTextBodyValues: true,
          maxBodyValueBytes,
        },
        'b',
      ],
    ],
    undefined,
    signal,
  );

  const list = (res.methodResponses[0]?.[1] as { list?: Pick<EmailFull, 'id' | 'bodyValues'>[] } | undefined)?.list ?? [];
  for (const item of list) {
    result.set(item.id, item.bodyValues ?? {});
  }
  return result;
}

/**
 * Fetches exact server-side counts for all 4 agent workflow statuses (excluding Trash/Junk)
 * and user-authored Drafts (excluding live `$draft + qz-progress` cards) in one JMAP roundtrip.
 */
export async function fetchSidebarCounts(
  client: JmapClient,
  mailboxes: Mailbox[],
  signal?: AbortSignal,
): Promise<SidebarCounts> {
  const trashId = mailboxes.find((m) => m.role === 'trash')?.id;
  const junkId = mailboxes.find((m) => m.role === 'junk')?.id;
  const draftsId = mailboxes.find((m) => m.role === 'drafts')?.id;
  const excludedIds = [trashId, junkId].filter((id): id is string => Boolean(id));

  const calls: [string, Record<string, unknown>, string][] = WORKFLOW_STATUSES.map((status) => [
    'Email/query',
    {
      accountId: client.accountId,
      filter: buildJmapFilter({ workflowStatus: status }, excludedIds),
      collapseThreads: true,
      limit: 0,
      calculateTotal: true,
    },
    `wf:${status}`,
  ]);

  if (draftsId) {
    calls.push([
      'Email/query',
      {
        accountId: client.accountId,
        filter: buildJmapFilter({ mailboxId: draftsId, excludeProgressDrafts: true }, []),
        collapseThreads: false,
        limit: 0,
        calculateTotal: true,
      },
      'drafts',
    ]);
  }

  const res = await client.call(calls, undefined, signal);
  const workflowCountByStatus: Record<WorkflowStatus, number> = {
    'qz-running': 0,
    'qz-needs-approval': 0,
    'qz-done': 0,
    'qz-error': 0,
  };
  let draftsCount = 0;

  for (const [, payload, tag] of res.methodResponses) {
    const total = (payload as { total?: number } | undefined)?.total ?? 0;
    if (tag === 'drafts') {
      draftsCount = total;
    } else if (tag.startsWith('wf:')) {
      const st = tag.slice(3) as WorkflowStatus;
      if (st in workflowCountByStatus) {
        workflowCountByStatus[st] = total;
      }
    }
  }

  return { workflowCountByStatus, draftsCount };
}
