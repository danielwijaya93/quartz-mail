// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BootstrapResponse, JmapSession } from '../src/shared/config-types.js';
import { JMAP_CORE, JMAP_MAIL, JMAP_SUBMISSION, type EmailFull, type Mailbox, type ThreadSummary } from '../src/shared/jmap-types.js';
import { JmapClient } from '../src/client/jmap/client.js';
import { fetchThreadListDelta, mergeConversationEmails, type LightweightMember } from '../src/client/jmap/queries.js';
import { MessageCard } from '../src/client/components/MessageCard.js';
import { ThreadList } from '../src/client/components/ThreadList.js';
import { ThemeProvider } from '../src/client/state/ThemeContext.js';
import {
  ByteBudgetLruCache,
  estimateBodyValuesBytes,
  useMailApp,
} from '../src/client/state/useMailApp.js';
import { LruCache } from '../src/client/utils/lru.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(maxObjectsInGet = 500): JmapSession {
  return {
    capabilities: {
      [JMAP_CORE]: { maxObjectsInGet },
      [JMAP_MAIL]: {},
      [JMAP_SUBMISSION]: {},
    },
    accounts: {
      acc1: {
        name: 'user@example.internal',
        isPersonal: true,
        isReadOnly: false,
        accountCapabilities: { [JMAP_MAIL]: {}, [JMAP_SUBMISSION]: {} },
      },
    },
    primaryAccounts: { [JMAP_MAIL]: 'acc1', [JMAP_SUBMISSION]: 'acc1' },
    username: 'user@example.internal',
    apiUrl: '/api/jmap/api',
    downloadUrl: '/api/jmap/download/{accountId}/{blobId}/{name}?accept={type}',
    uploadUrl: '/api/jmap/upload/{accountId}/',
    eventSourceUrl: '/api/jmap/events',
    state: 's0',
  };
}

const TEST_MAILBOXES: Mailbox[] = [
  {
    id: 'mb-inbox',
    name: 'Inbox',
    parentId: null,
    role: 'inbox',
    sortOrder: 0,
    totalEmails: 2,
    unreadEmails: 0,
    totalThreads: 2,
    unreadThreads: 0,
  },
  {
    id: 'mb-trash',
    name: 'Trash',
    parentId: null,
    role: 'trash',
    sortOrder: 5,
    totalEmails: 0,
    unreadEmails: 0,
    totalThreads: 0,
    unreadThreads: 0,
  },
];

describe('JmapClient maxObjectsInGet & fetchEmailChanges paging', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('honors server coreCap.maxObjectsInGet above 200', () => {
    const client500 = new JmapClient(makeSession(500));
    expect(client500.maxObjectsInGet).toBe(500);

    const clientDefault = new JmapClient(makeSession(0));
    expect(clientDefault.maxObjectsInGet).toBe(200);
  });

  it('loops while hasMoreChanges is true and deduplicates changed IDs', async () => {
    const client = new JmapClient(makeSession(500));
    const callSpy = vi
      .spyOn(client, 'call')
      .mockResolvedValueOnce({
        sessionState: 's1',
        methodResponses: [
          [
            'Email/changes',
            {
              newState: 'e2',
              hasMoreChanges: true,
              created: ['c1', 'c2'],
              updated: ['u1'],
              destroyed: ['d1'],
            },
            'ec',
          ],
        ],
      })
      .mockResolvedValueOnce({
        sessionState: 's1',
        methodResponses: [
          [
            'Email/changes',
            {
              newState: 'e3',
              hasMoreChanges: false,
              created: ['c3'],
              updated: ['u1', 'u2', 'c2'],
              destroyed: ['c1', 'u2'],
            },
            'ec',
          ],
        ],
      });

    const result = await client.fetchEmailChanges('e1');
    expect(callSpy).toHaveBeenCalledTimes(2);
    expect(callSpy.mock.calls[0]?.[0][0]?.[1]).toMatchObject({ sinceState: 'e1', maxChanges: 100 });
    expect(callSpy.mock.calls[1]?.[0][0]?.[1]).toMatchObject({ sinceState: 'e2', maxChanges: 100 });
    expect(result).toEqual({
      cannotCalculateChanges: false,
      newState: 'e3',
      hasMoreChanges: false,
      created: ['c2', 'c3'],
      updated: ['u1', 'c2'],
      destroyed: ['d1', 'c1', 'u2'],
    });
  });

  it('returns cannotCalculateChanges if hasMoreChanges does not advance state', async () => {
    const client = new JmapClient(makeSession(500));
    vi.spyOn(client, 'call').mockResolvedValueOnce({
      sessionState: 's1',
      methodResponses: [
        [
          'Email/changes',
          {
            newState: 'e1',
            hasMoreChanges: true,
            created: [],
            updated: [],
            destroyed: [],
          },
          'ec',
        ],
      ],
    });

    const result = await client.fetchEmailChanges('e1');
    expect(result).toEqual({ cannotCalculateChanges: true });
  });
});

describe('Email/queryChanges delta sync & object identity', () => {
  it('falls back cleanly to cannotCalculateChanges when server rejects Email/queryChanges', async () => {
    const client = new JmapClient(makeSession(500));
    vi.spyOn(client, 'fetchEmailQueryChanges').mockResolvedValueOnce({
      cannotCalculateChanges: true,
    });

    const cache = new LruCache<string, LightweightMember>(100);
    const res = await fetchThreadListDelta(
      client,
      { mailboxId: 'mb-inbox' },
      TEST_MAILBOXES,
      cache,
      [],
      0,
      'q1',
      { created: ['e-new'], updated: [], destroyed: [] },
      50,
    );
    expect(res).toEqual({ cannotCalculateChanges: true });
  });

  it('applies added/removed incrementally and preserves untouched ThreadSummary identity', async () => {
    const t1: ThreadSummary = {
      threadId: 't1',
      representativeEmailId: 'e1',
      emailIds: ['e1'],
      visibleEmailCount: 1,
      subject: 'Thread 1',
      preview: 'One',
      receivedAt: '2026-12-25T10:00:00Z',
      participants: [{ email: 'a@example.internal' }],
      isUnread: false,
      isStarred: false,
      hasAttachment: false,
      hasProgressDraft: false,
      mailboxIds: { 'mb-inbox': true },
      workflowStatus: null,
    };
    const t2: ThreadSummary = {
      ...t1,
      threadId: 't2',
      representativeEmailId: 'e2',
      emailIds: ['e2'],
      subject: 'Thread 2',
      preview: 'Two',
    };

    const client = new JmapClient(makeSession(500));
    vi.spyOn(client, 'fetchEmailQueryChanges').mockResolvedValueOnce({
      cannotCalculateChanges: false,
      oldQueryState: 'q1',
      newQueryState: 'q2',
      total: 3,
      removed: [],
      added: [{ id: 'e3', index: 0 }],
    });
    const callSpy = vi.spyOn(client, 'call').mockResolvedValueOnce({
      sessionState: 's1',
      methodResponses: [
        [
          'Email/get',
          {
            list: [
              {
                id: 'e3',
                threadId: 't3',
                from: [{ email: 'b@example.internal' }],
                to: [{ email: 'user@example.internal' }],
                subject: 'New Thread 3',
                preview: 'Three',
                receivedAt: '2026-12-25T11:00:00Z',
                keywords: {},
                mailboxIds: { 'mb-inbox': true },
                hasAttachment: false,
              },
            ],
          },
          'e',
        ],
        ['Thread/get', { list: [{ id: 't3', emailIds: ['e3'] }] }, 't'],
      ],
    });

    const cache = new LruCache<string, LightweightMember>(100);
    const res = await fetchThreadListDelta(
      client,
      { mailboxId: 'mb-inbox' },
      TEST_MAILBOXES,
      cache,
      [t1, t2],
      2,
      'q1',
      { created: ['e3'], updated: [], destroyed: [] },
      50,
    );

    expect(callSpy).toHaveBeenCalledTimes(1);
    expect(res.cannotCalculateChanges).toBe(false);
    if (!res.cannotCalculateChanges) {
      expect(res.changed).toBe(true);
      expect(res.queryState).toBe('q2');
      expect(res.total).toBe(3);
      expect(res.threads.map((t) => t.threadId)).toEqual(['t3', 't1', 't2']);
      // Exact object identity preserved for untouched rows
      expect(res.threads[1]).toBe(t1);
      expect(res.threads[2]).toBe(t2);
    }
  });

  it('refreshes only dirty in-place thread when Email/queryChanges returns no add/remove', async () => {
    const t1: ThreadSummary = {
      threadId: 't1',
      representativeEmailId: 'e1',
      emailIds: ['e1'],
      visibleEmailCount: 1,
      subject: 'Thread 1',
      preview: 'One',
      receivedAt: '2026-12-25T10:00:00Z',
      participants: [{ email: 'a@example.internal' }],
      isUnread: true,
      isStarred: false,
      hasAttachment: false,
      hasProgressDraft: false,
      mailboxIds: { 'mb-inbox': true },
      workflowStatus: null,
    };
    const t2: ThreadSummary = { ...t1, threadId: 't2', representativeEmailId: 'e2', emailIds: ['e2'] };

    const client = new JmapClient(makeSession(500));
    vi.spyOn(client, 'fetchEmailQueryChanges').mockResolvedValueOnce({
      cannotCalculateChanges: false,
      oldQueryState: 'q1',
      newQueryState: 'q2',
      total: 2,
      removed: [],
      added: [],
    });
    const callSpy = vi.spyOn(client, 'call').mockResolvedValueOnce({
      sessionState: 's1',
      methodResponses: [
        [
          'Email/get',
          {
            list: [
              {
                id: 'e1',
                threadId: 't1',
                from: [{ email: 'a@example.internal' }],
                subject: 'Thread 1',
                preview: 'One',
                receivedAt: '2026-12-25T10:00:00Z',
                keywords: { $seen: true, $flagged: true },
                mailboxIds: { 'mb-inbox': true },
                hasAttachment: false,
              },
            ],
          },
          'e',
        ],
        ['Thread/get', { list: [{ id: 't1', emailIds: ['e1'] }] }, 't'],
      ],
    });

    const cache = new LruCache<string, LightweightMember>(100);
    const res = await fetchThreadListDelta(
      client,
      { mailboxId: 'mb-inbox' },
      TEST_MAILBOXES,
      cache,
      [t1, t2],
      2,
      'q1',
      { created: [], updated: ['e1'], destroyed: [] },
      50,
    );

    expect(callSpy).toHaveBeenCalledTimes(1);
    expect(res.cannotCalculateChanges).toBe(false);
    if (!res.cannotCalculateChanges) {
      expect(res.threads[0]?.isUnread).toBe(false);
      expect(res.threads[0]?.isStarred).toBe(true);
      expect(res.threads[1]).toBe(t2);
    }
  });

  it('mergeConversationEmails preserves EmailFull object identity for unchanged messages', () => {
    const e1: EmailFull = {
      id: 'e1',
      threadId: 't1',
      mailboxIds: { 'mb-inbox': true },
      keywords: { $seen: true },
      receivedAt: '2026-12-25T10:00:00Z',
      preview: 'Hello',
      hasAttachment: false,
      bodyValues: { p1: { value: '<p>Hello</p>', isEncodingProblem: false, isTruncated: false } },
    };
    const e2: EmailFull = {
      ...e1,
      id: 'e2',
      keywords: { $seen: true, $flagged: false },
      bodyValues: { p1: { value: '<p>World</p>', isEncodingProblem: false, isTruncated: false } },
    };

    const clonedSame = mergeConversationEmails([e1, e2], [
      { ...e1, keywords: { $seen: true }, mailboxIds: { 'mb-inbox': true } },
      { ...e2, keywords: { $seen: true }, mailboxIds: { 'mb-inbox': true } },
    ]);
    expect(clonedSame[0]).toBe(e1);
    expect(clonedSame[1]).toBe(e2);

    const withUpdate = mergeConversationEmails([e1, e2], [
      { ...e1 },
      { ...e2, keywords: { $seen: true, $flagged: true } },
    ]);
    expect(withUpdate[0]).toBe(e1);
    expect(withUpdate[1]).not.toBe(e2);
    expect(withUpdate[1]?.keywords.$flagged).toBe(true);
  });
});

describe('ByteBudgetLruCache', () => {
  it('evicts least-recently-used large entries based on byte budget', () => {
    const cache = new ByteBudgetLruCache<string, EmailFull['bodyValues']>(
      200,
      estimateBodyValuesBytes,
    );
    const makeBv = (chars: number) => ({
      p1: { value: 'a'.repeat(chars), isEncodingProblem: false, isTruncated: false },
    });

    // Each 40-char UTF-16 string = 80 bytes
    cache.set('k1', makeBv(40));
    cache.set('k2', makeBv(40));
    expect(cache.usedBytes).toBe(160);
    expect(cache.size).toBe(2);

    // Touch k1 so k2 is LRU
    cache.get('k1');

    // Adding 80 bytes pushes total to 240 > 200 -> evicts k2
    cache.set('k3', makeBv(40));
    expect(cache.has('k2')).toBe(false);
    expect(cache.has('k1')).toBe(true);
    expect(cache.has('k3')).toBe(true);
    expect(cache.usedBytes).toBe(160);

    // Single oversized entry (> 200 bytes) is skipped without wiping existing cache
    cache.set('huge', makeBv(200));
    expect(cache.has('huge')).toBe(false);
    expect(cache.has('k1')).toBe(true);
    expect(cache.has('k3')).toBe(true);
    expect(cache.usedBytes).toBe(160);

    // Delete updates usedBytes
    expect(cache.delete('k1')).toBe(true);
    expect(cache.usedBytes).toBe(80);

    // Clear resets everything
    cache.clear();
    expect(cache.usedBytes).toBe(0);
    expect(cache.size).toBe(0);
  });
});

function MailAppHarness({ onValue }: { onValue: (value: ReturnType<typeof useMailApp>) => void }) {
  onValue(useMailApp());
  return null;
}

describe('Unrelated SSE Email/changes does not reload open conversation', () => {
  class FakeEventSource {
    static instances: FakeEventSource[] = [];
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private listeners = new Map<string, ((ev: MessageEvent) => void)[]>();

    constructor(public url: string) {
      FakeEventSource.instances.push(this);
    }

    addEventListener(type: string, cb: (ev: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }

    emit(type: string, data: unknown) {
      for (const cb of this.listeners.get(type) ?? []) {
        cb({ data: JSON.stringify(data) } as MessageEvent);
      }
    }

    close() {}
  }

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps open conversation EmailFull identity intact when another thread receives a message', async () => {
    const email1Full: EmailFull = {
      id: 'e1',
      threadId: 't1',
      mailboxIds: { 'mb-inbox': true },
      keywords: { $seen: true },
      from: [{ email: 'alice@example.internal' }],
      to: [{ email: 'user@example.internal' }],
      subject: 'Open Thread',
      receivedAt: '2026-12-25T10:00:00Z',
      preview: 'Hello from open thread',
      hasAttachment: false,
      textBody: [{ partId: 'p1', type: 'text/plain', size: 10 }],
    };

    const jmapRequests: [string, Record<string, unknown>, string][][] = [];
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.endsWith('/api/bootstrap')) {
        const boot: BootstrapResponse = {
          config: {
            accountEmail: 'user@example.internal',
            defaultDomain: 'example.internal',
            basePath: '',
            aliases: [],
          },
          session: makeSession(500),
        };
        return new Response(JSON.stringify(boot), { status: 200 });
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        methodCalls: [string, Record<string, unknown>, string][];
      };
      jmapRequests.push(body.methodCalls);

      const responses: [string, Record<string, unknown>, string][] = body.methodCalls.map(
        ([method, args, tag]) => {
          if (method === 'Mailbox/get') {
            return [method, { list: TEST_MAILBOXES, state: 'mb1' }, tag];
          }
          if (method === 'Identity/get') {
            return [method, { list: [{ id: 'id1', name: 'Me', email: 'user@example.internal' }] }, tag];
          }
          if (method === 'Email/query') {
            if (tag === 'q') {
              return [method, { ids: ['e1'], total: 1, queryState: 'q1' }, tag];
            }
            return [method, { total: 0 }, tag];
          }
          if (method === 'Email/changes') {
            return [
              method,
              {
                newState: 'es2',
                hasMoreChanges: false,
                created: ['e-other'],
                updated: [],
                destroyed: [],
              },
              tag,
            ];
          }
          if (method === 'Email/queryChanges') {
            return [
              method,
              {
                oldQueryState: 'q1',
                newQueryState: 'q2',
                total: 2,
                removed: [],
                added: [{ id: 'e-other', index: 0 }],
              },
              tag,
            ];
          }
          if (method === 'Thread/get') {
            const ids = args.ids as string[] | undefined;
            if (ids && ids.length === 1 && ids[0] === 't1') {
              return [method, { list: [{ id: 't1', emailIds: ['e1'] }] }, tag];
            }
            return [method, { list: [{ id: 't1', emailIds: ['e1'] }, { id: 't-other', emailIds: ['e-other'] }] }, tag];
          }
          if (method === 'Email/get') {
            const props = args.properties as string[] | undefined;
            if (props?.includes('bodyValues')) {
              return [
                method,
                {
                  list: [
                    {
                      id: 'e1',
                      bodyValues: { p1: { value: 'Hello body', isEncodingProblem: false, isTruncated: false } },
                    },
                  ],
                },
                tag,
              ];
            }
            const reqIds = args.ids as string[] | undefined;
            if (reqIds?.includes('e-other')) {
              return [
                method,
                {
                  state: 'es2',
                  list: [
                    {
                      id: 'e-other',
                      threadId: 't-other',
                      mailboxIds: { 'mb-inbox': true },
                      keywords: {},
                      from: [{ email: 'bob@example.internal' }],
                      subject: 'Unrelated Thread',
                      receivedAt: '2026-12-25T11:00:00Z',
                      preview: 'New unrelated mail',
                      hasAttachment: false,
                    },
                  ],
                },
                tag,
              ];
            }
            return [method, { state: 'es1', list: [email1Full] }, tag];
          }
          return [method, {}, tag];
        },
      );

      return new Response(JSON.stringify({ sessionState: 's1', methodResponses: responses }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    let latestApp!: ReturnType<typeof useMailApp>;
    await act(async () => {
      root.render(createElement(MailAppHarness, { onValue: (value) => { latestApp = value; } }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await latestApp.openThread('t1');
    });

    const initialEmailRef = latestApp.conversation[0];
    expect(initialEmailRef?.id).toBe('e1');

    jmapRequests.length = 0;

    // Emit SSE StateChange for a new email in a DIFFERENT thread
    const es = FakeEventSource.instances[0]!;
    await act(async () => {
      es.onopen?.();
      es.emit('state', { '@type': 'StateChange', changed: { acc1: { Email: 'es2' } } });
      await vi.advanceTimersByTimeAsync(300);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Conversation membership check ran via Thread/get, but NO bodyValues reload ran!
    const fetchedBodyValues = jmapRequests.some((batch) =>
      batch.some(
        ([method, args]) =>
          method === 'Email/get' &&
          Array.isArray(args.properties) &&
          args.properties.includes('bodyValues'),
      ),
    );
    expect(fetchedBodyValues).toBe(false);

    // Email/queryChanges was used instead of full Email/query
    const usedQueryChanges = jmapRequests.some((batch) =>
      batch.some(([method]) => method === 'Email/queryChanges'),
    );
    const usedFullEmailQuery = jmapRequests.some((batch) =>
      batch.some(([method, , tag]) => method === 'Email/query' && tag === 'q'),
    );
    expect(usedQueryChanges).toBe(true);
    expect(usedFullEmailQuery).toBe(false);

    // Open conversation EmailFull object identity is completely preserved
    expect(latestApp.conversation[0]).toBe(initialEmailRef);
    // New unrelated thread was inserted into the thread list
    expect(latestApp.threads.map((t) => t.threadId)).toEqual(['t-other', 't1']);
  });
});

describe('Render amplification fixes', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('uses a single module-level window message listener across multiple expanded HTML MessageCards', () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    const config = {
      accountEmail: 'user@example.internal',
      defaultDomain: 'example.internal',
      basePath: '',
      aliases: [],
    };
    const fakeClient = {
      accountId: 'acc1',
      buildDownloadUrl: (blobId: string, name: string, type: string) =>
        `/dl/${blobId}/${name}?type=${type}`,
    } as unknown as JmapClient;

    const makeHtmlEmail = (id: string): EmailFull => ({
      id,
      threadId: 't1',
      mailboxIds: { 'mb-inbox': true },
      keywords: { $seen: true },
      from: [{ email: 'sender@example.internal' }],
      to: [{ email: 'user@example.internal' }],
      receivedAt: '2026-12-25T10:00:00Z',
      preview: 'html',
      hasAttachment: false,
      htmlBody: [{ partId: 'h1', type: 'text/html', size: 20 }],
      bodyValues: { h1: { value: `<p>Card ${id}</p>`, isEncodingProblem: false, isTruncated: false } },
    });

    const onToggleExpand = vi.fn();
    const onToggleStar = vi.fn();
    const onReply = vi.fn();
    const onLoadFullBody = vi.fn();
    const onPreviewAttachment = vi.fn();

    act(() => {
      root.render(
        createElement(
          ThemeProvider,
          null,
          createElement('div', null, [
            createElement(MessageCard, {
              key: 'm1',
              email: makeHtmlEmail('m1'),
              config,
              client: fakeClient,
              expanded: true,
              loadingBody: false,
              onToggleExpand,
              onToggleStar,
              onReply,
              onLoadFullBody,
              onPreviewAttachment,
            }),
            createElement(MessageCard, {
              key: 'm2',
              email: makeHtmlEmail('m2'),
              config,
              client: fakeClient,
              expanded: true,
              loadingBody: false,
              onToggleExpand,
              onToggleStar,
              onReply,
              onLoadFullBody,
              onPreviewAttachment,
            }),
          ]),
        ),
      );
    });

    const messageAddCalls = addSpy.mock.calls.filter(([type]) => type === 'message');
    expect(messageAddCalls).toHaveLength(1);

    act(() => {
      root.unmount();
    });
    const messageRemoveCalls = removeSpy.mock.calls.filter(([type]) => type === 'message');
    expect(messageRemoveCalls).toHaveLength(1);
    root = createRoot(container);
  });

  it('sets content-visibility: auto and contain-intrinsic-size: 40px on ThreadRow', () => {
    const thread: ThreadSummary = {
      threadId: 't1',
      representativeEmailId: 'e1',
      emailIds: ['e1'],
      visibleEmailCount: 1,
      subject: 'Row test',
      preview: 'snippet',
      receivedAt: '2026-12-25T10:00:00Z',
      participants: [{ email: 'a@example.internal' }],
      isUnread: false,
      isStarred: false,
      hasAttachment: false,
      hasProgressDraft: false,
      mailboxIds: { 'mb-inbox': true },
      workflowStatus: null,
    };

    act(() => {
      root.render(
        createElement(ThreadList, {
          title: 'Inbox',
          currentRole: 'inbox',
          searchQuery: '',
          threads: [thread],
          total: 1,
          loading: false,
          loadingMore: false,
          config: {
            accountEmail: 'user@example.internal',
            defaultDomain: 'example.internal',
            basePath: '',
            aliases: [],
          },
          selectedIds: new Set<string>(),
          focusedIndex: 0,
          onlyUnread: false,
          onlyAttachments: false,
          hasArchiveMailbox: true,
          onSelectChange: vi.fn(),
          onFocusIndex: vi.fn(),
          onOpenThread: vi.fn(),
          onToggleStar: vi.fn(),
          onArchive: vi.fn(),
          onMoveToInbox: vi.fn(),
          onTrash: vi.fn(),
          onMarkRead: vi.fn(),
          onToggleUnreadFilter: vi.fn(),
          onToggleAttachmentsFilter: vi.fn(),
          onRefresh: vi.fn(),
          onLoadMore: vi.fn(),
        }),
      );
    });

    const row = container.querySelector<HTMLDivElement>('[role="row"]');
    expect(row?.style.contentVisibility).toBe('auto');
    expect(row?.style.containIntrinsicSize).toBe('40px');
  });
});
