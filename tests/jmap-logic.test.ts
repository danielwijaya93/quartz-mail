import { describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from '../src/shared/config-types.js';
import type { EmailFull, EmailMetadata, Mailbox, Thread } from '../src/shared/jmap-types.js';
import { applyMailboxDelta, type JmapClient } from '../src/client/jmap/client.js';
import {
  buildDraftAndSubmissionCalls,
  buildDraftInitials,
  buildDraftOnlyCalls,
  findThreadingParent,
  buildForwardContent,
  buildThreadingHeaders,
  computeReplyRecipients,
  renderMarkdownToEmailHtml,
  stripAngleBrackets,
  stripHtmlToText,
} from '../src/client/jmap/compose.js';
import { buildJmapFilter, buildThreadSummary, fetchThreadList, type LightweightMember } from '../src/client/jmap/queries.js';
import {
  expandRecipientToken,
  parseRecipientList,
  resolveDisplayContact,
} from '../src/client/utils/contacts.js';
import { cleanPreviewSnippet, formatFullDateTime, formatListTime, linkifyPlainText } from '../src/client/utils/format.js';
import { LruCache } from '../src/client/utils/lru.js';
import { splitHtmlQuotes, splitPlainTextQuotes } from '../src/client/utils/quotes.js';
import { decodeHashRoute, encodeHashRoute } from '../src/client/utils/routing.js';

const TEST_CONFIG: ClientConfig = {
  accountEmail: 'user@example.internal',
  defaultDomain: 'example.internal',
  basePath: '/mail',
  aliases: [
    { shorthand: 'quartz', email: 'quartz@example.internal', label: 'Quartz', color: '#6366f1' },
    { shorthand: 'macmini', email: 'macmini@example.internal', label: 'Mac Mini', color: '#0ea5e9' },
    { shorthand: 'me', email: 'user@example.internal', label: 'me', color: '#10b981' },
  ],
};

describe('Shorthand contact resolution', () => {
  it('expands quartz, macmini, bare usernames, and full addresses', () => {
    expect(expandRecipientToken('quartz', TEST_CONFIG)?.email).toBe('quartz@example.internal');
    expect(expandRecipientToken('macmini', TEST_CONFIG)?.email).toBe('macmini@example.internal');
    expect(expandRecipientToken('worker1', TEST_CONFIG)?.email).toBe('worker1@example.internal');
    expect(expandRecipientToken('Alice <alice@example.com>', TEST_CONFIG)).toEqual({
      name: 'Alice',
      email: 'alice@example.com',
    });
    expect(parseRecipientList('quartz, macmini, quartz@example.internal', TEST_CONFIG)).toHaveLength(2);
  });

  it('displays shorthand labels for example.internal contacts and self', () => {
    expect(resolveDisplayContact({ email: 'quartz@example.internal' }, TEST_CONFIG).shorthand).toBe('quartz');
    expect(resolveDisplayContact({ email: 'user@example.internal' }, TEST_CONFIG).shorthand).toBe('me');
    expect(resolveDisplayContact({ email: 'bot@example.internal' }, TEST_CONFIG).shorthand).toBe('bot');
  });
});

describe('JMAP threading & RFC 8621 draft->submission flow', () => {
  it('strips angle brackets and caps references at 20 preserving root', () => {
    expect(stripAngleBrackets('<abc@example.internal>')).toBe('abc@example.internal');

    const refs = Array.from({ length: 25 }, (_, i) => `<msg-${i}@example.internal>`);
    const parent = {
      id: 'e1',
      threadId: 't1',
      mailboxIds: {},
      keywords: {},
      receivedAt: '2026-12-25T10:00:00Z',
      preview: '',
      hasAttachment: false,
      messageId: ['<msg-25@example.internal>'],
      references: refs,
    } satisfies EmailFull;

    const headers = buildThreadingHeaders(parent);
    expect(headers.inReplyTo).toEqual(['msg-25@example.internal']);
    expect(headers.references).toHaveLength(20);
    expect(headers.references?.[0]).toBe('msg-0@example.internal');
    expect(headers.references?.[19]).toBe('msg-25@example.internal');
  });

  it('computes reply and reply-all recipients accurately', () => {
    const email: EmailFull = {
      id: 'e1',
      threadId: 't1',
      mailboxIds: {},
      keywords: {},
      receivedAt: '2026-12-25T10:00:00Z',
      preview: '',
      hasAttachment: false,
      from: [{ email: 'quartz@example.internal' }],
      to: [{ email: 'user@example.internal' }, { email: 'macmini@example.internal' }],
      cc: [{ email: 'other@example.com' }],
    };

    const reply = computeReplyRecipients(email, 'user@example.internal', 'reply');
    expect(reply.to.map((a) => a.email)).toEqual(['quartz@example.internal']);

    const replyAll = computeReplyRecipients(email, 'user@example.internal', 'reply-all');
    expect(replyAll.to.map((a) => a.email)).toEqual(['quartz@example.internal', 'macmini@example.internal']);
    expect(replyAll.cc.map((a) => a.email)).toEqual(['other@example.com']);
  });

  it('builds forwarded subject, headers, stripped body, and carries over existing blobId attachments', () => {
    const email: EmailFull = {
      id: 'e-fwd',
      threadId: 't-fwd',
      mailboxIds: { 'mb-inbox': true },
      keywords: { $seen: true },
      receivedAt: '2026-12-25T10:00:00Z',
      from: [{ name: 'Alice External', email: 'alice@external.org' }],
      to: [{ email: 'user@example.internal' }],
      subject: 'Quarterly Report',
      preview: 'Fallback preview',
      hasAttachment: true,
      htmlBody: [{ partId: 'p-html', type: 'text/html', size: 100 }],
      bodyValues: {
        'p-html': {
          value: '<style>body{color:red}</style><p>Hello <b>team</b>,</p><p>See attached &amp; enjoy!</p>',
          isEncodingProblem: false,
          isTruncated: false,
        },
      },
      attachments: [
        { blobId: 'blob-pdf-1', name: 'report.pdf', type: 'application/pdf', size: 4096 },
      ],
    };

    const fwd = buildForwardContent(email);
    expect(fwd.subject).toBe('Fwd: Quarterly Report');
    expect(fwd.body).toContain('---------- Forwarded message ----------');
    expect(fwd.body).toContain('From: Alice External <alice@external.org>');
    expect(fwd.body).toContain('Subject: Quarterly Report');
    expect(fwd.body).toContain('To: user@example.internal');
    expect(fwd.body).toContain('Hello team,');
    expect(fwd.body).toContain('See attached & enjoy!');
    expect(fwd.body).not.toContain('color:red');
    expect(fwd.attachments).toEqual([
      { blobId: 'blob-pdf-1', name: 'report.pdf', type: 'application/pdf', size: 4096 },
    ]);

    expect(stripHtmlToText('<div>Line 1<br/>Line 2</div>')).toBe('Line 1\nLine 2');
  });

  it('builds inline-edit initials from a draft: text body, then HTML, then preview', () => {
    const base = {
      id: 'd1',
      threadId: 't-d',
      mailboxIds: { 'mb-drafts': true },
      keywords: { $draft: true, $seen: true },
      receivedAt: '2026-12-25T10:00:00Z',
      preview: 'Preview fallback',
      hasAttachment: true,
      to: [{ email: 'quartz@example.internal' }],
      cc: [{ email: 'other@example.com' }],
      subject: '  Draft subject  ',
      attachments: [
        { blobId: 'blob-1', name: 'a.pdf', type: 'application/pdf', size: 10 },
        { name: 'no-blob.txt', type: 'text/plain', size: 5 },
      ],
    } satisfies EmailFull;

    const withText: EmailFull = {
      ...base,
      textBody: [{ partId: 'p-text', type: 'text/plain', size: 5 }],
      htmlBody: [{ partId: 'p-html', type: 'text/html', size: 5 }],
      bodyValues: {
        'p-text': { value: 'Plain body', isEncodingProblem: false, isTruncated: false },
        'p-html': { value: '<p>Html body</p>', isEncodingProblem: false, isTruncated: false },
      },
    };
    const initials = buildDraftInitials(withText);
    expect(initials.body).toBe('Plain body');
    expect(initials.subject).toBe('Draft subject');
    expect(initials.attachments).toEqual([
      { blobId: 'blob-1', name: 'a.pdf', type: 'application/pdf', size: 10 },
    ]);

    const htmlOnly: EmailFull = {
      ...base,
      to: null,
      cc: null,
      subject: null,
      attachments: [],
      htmlBody: [{ partId: 'p-html', type: 'text/html', size: 5 }],
      bodyValues: {
        'p-html': { value: '<p>Hello <b>team</b>,</p>', isEncodingProblem: false, isTruncated: false },
      },
    };
    const htmlInitials = buildDraftInitials(htmlOnly);
    expect(htmlInitials.body).toContain('Hello team,');
    expect(htmlInitials.to).toEqual([]);
    expect(htmlInitials.cc).toEqual([]);
    expect(htmlInitials.subject).toBe('');

    expect(buildDraftInitials({ ...base, attachments: [] }).body).toBe('Preview fallback');
  });

  it('resolves a reply-origin draft parent for threading, preserves headers when absent, and returns none for standalone drafts', () => {
    const parent: EmailFull = {
      id: 'e-parent',
      threadId: 't1',
      mailboxIds: {},
      keywords: {},
      receivedAt: '2026-12-25T10:00:00Z',
      preview: '',
      hasAttachment: false,
      messageId: ['<parent@example.internal>'],
    };
    const replyDraft: EmailFull = {
      ...parent,
      id: 'd-reply',
      keywords: { $draft: true },
      messageId: ['<draft@example.internal>'],
      inReplyTo: ['<parent@example.internal>'],
      references: ['<root@example.internal>', '<parent@example.internal>'],
    };
    const standalone: EmailFull = { ...replyDraft, id: 'd-new', inReplyTo: null, references: null };

    expect(findThreadingParent(replyDraft, [parent, replyDraft])?.id).toBe('e-parent');
    expect(findThreadingParent(standalone, [parent, standalone])).toBeUndefined();

    const fallback = findThreadingParent(replyDraft, [replyDraft]);
    expect(fallback).toBeDefined();
    expect(fallback?.id).toBe('');
    expect(buildThreadingHeaders(fallback)).toEqual({
      inReplyTo: ['parent@example.internal'],
      references: ['root@example.internal', 'parent@example.internal'],
    });
  });

  it('creates draft in drafts mailbox and moves to sent via onSuccessUpdateEmail', () => {
    const calls = buildDraftAndSubmissionCalls(
      'acc1',
      { email: 'user@example.internal' },
      'id-1',
      'mb-drafts',
      'mb-sent',
      {
        to: [{ email: 'quartz@example.internal' }],
        subject: 'Hello',
        markdownBody: '**Bold** text',
      },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]![0]).toBe('Email/set');
    const createDraft = (calls[0]![1].create as Record<string, Record<string, unknown>>).draft!;
    expect(createDraft.mailboxIds).toEqual({ 'mb-drafts': true });
    expect(createDraft.keywords).toEqual({ $draft: true, $seen: true });
    expect(createDraft.bodyStructure).toBeUndefined();
    expect(createDraft.textBody).toEqual([{ partId: 'text', type: 'text/plain' }]);
    expect(createDraft.htmlBody).toEqual([{ partId: 'html', type: 'text/html' }]);

    expect(calls[1]![0]).toBe('EmailSubmission/set');
    const onSuccess = calls[1]![1].onSuccessUpdateEmail as Record<string, Record<string, unknown>>;
    expect(onSuccess['#sub']).toEqual({
      mailboxIds: { 'mb-sent': true },
      'keywords/$draft': null,
      'keywords/$seen': true,
    });
  });

  it('uses textBody/htmlBody without bodyStructure when sending attachments (RFC 8621 §4.6)', () => {
    const calls = buildDraftAndSubmissionCalls(
      'acc1',
      { email: 'user@example.internal' },
      'id-1',
      'mb-drafts',
      'mb-sent',
      {
        to: [{ email: 'quartz@example.internal' }],
        subject: 'With screenshot',
        markdownBody: 'See attached.',
        attachments: [
          { blobId: 'blob-1', name: 'screen.png', type: 'image/png', size: 12345 },
        ],
      },
    );

    const createDraft = (calls[0]![1].create as Record<string, Record<string, unknown>>).draft!;
    expect(createDraft.bodyStructure).toBeUndefined();
    expect(createDraft.textBody).toEqual([{ partId: 'text', type: 'text/plain' }]);
    expect(createDraft.htmlBody).toEqual([{ partId: 'html', type: 'text/html' }]);
    expect(createDraft.attachments).toEqual([
      { blobId: 'blob-1', name: 'screen.png', type: 'image/png', disposition: 'attachment' },
    ]);
  });

  it('draft-only calls create a $draft in Drafts without any submission call', () => {
    const calls = buildDraftOnlyCalls('acc1', { email: 'user@example.internal' }, 'mb-drafts', {
      to: [{ email: 'quartz@example.internal' }],
      subject: 'Unfinished',
      markdownBody: 'still typing',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('Email/set');
    const createDraft = (calls[0]![1].create as Record<string, Record<string, unknown>>).draft!;
    expect(createDraft.mailboxIds).toEqual({ 'mb-drafts': true });
    expect(createDraft.keywords).toEqual({ $draft: true, $seen: true });
    expect(createDraft.subject).toBe('Unfinished');
    expect(calls.some(([method]) => method === 'EmailSubmission/set')).toBe(false);
  });

  it('draft-only calls allow an empty recipient while composing', () => {
    const calls = buildDraftOnlyCalls('acc1', { email: 'user@example.internal' }, 'mb-drafts', {
      to: [],
      subject: '',
      markdownBody: 'body only so far',
    });
    const createDraft = (calls[0]![1].create as Record<string, Record<string, unknown>>).draft!;
    expect(createDraft.to).toEqual([]);
    expect(createDraft.subject).toBe('');
    expect(calls[0]![1].destroy).toBeUndefined();
  });

  it('draft-only calls replace an existing draft via create + destroy (RFC 8621 immutability)', () => {
    const calls = buildDraftOnlyCalls(
      'acc1',
      { email: 'user@example.internal' },
      'mb-drafts',
      {
        to: [{ email: 'quartz@example.internal' }],
        subject: 'Edited',
        markdownBody: 'updated body',
      },
      undefined,
      'old-draft-1',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('Email/set');
    expect(calls[0]![1].update).toBeUndefined();
    expect(calls[0]![1].destroy).toEqual(['old-draft-1']);
    const createDraft = (calls[0]![1].create as Record<string, Record<string, unknown>>).draft!;
    expect(createDraft.subject).toBe('Edited');
  });
});

describe('Thread summary Trash/Junk exclusion', () => {
  it('excludes deleted Trash messages from Inbox thread count and unread status', () => {
    const rep: EmailMetadata = {
      id: 'e1',
      threadId: 't1',
      mailboxIds: { 'mb-inbox': true },
      keywords: { $seen: true },
      receivedAt: '2026-12-25T10:00:00Z',
      from: [{ email: 'quartz@example.internal' }],
      subject: 'Test',
      preview: 'Hello world',
      hasAttachment: false,
    };
    const thread: Thread = { id: 't1', emailIds: ['e1', 'e2'] };
    const members = new Map<string, LightweightMember>([
      [
        'e1',
        {
          id: 'e1',
          threadId: 't1',
          from: [{ email: 'quartz@example.internal' }],
          keywords: { $seen: true },
          mailboxIds: { 'mb-inbox': true },
          hasAttachment: false,
        },
      ],
      [
        'e2',
        {
          id: 'e2',
          threadId: 't1',
          from: [{ email: 'spammer@bad.test' }],
          keywords: {}, // unread, but in Trash!
          mailboxIds: { 'mb-trash': true },
          hasAttachment: true,
        },
      ],
    ]);

    const summary = buildThreadSummary(rep, thread, members, new Set(['mb-trash']));
    expect(summary.visibleEmailCount).toBe(1);
    expect(summary.isUnread).toBe(false);
    expect(summary.hasAttachment).toBe(false);
    expect(summary.participants.map((p) => p.email)).toEqual(['quartz@example.internal']);
  });

  it('uses latest non-draft thread member for latestFrom/latestTo even when viewing Sent Items', () => {
    const sentRep: EmailMetadata = {
      id: 'e-sent',
      threadId: 't1',
      mailboxIds: { 'mb-sent': true },
      keywords: { $seen: true },
      receivedAt: '2026-12-27T08:30:00Z',
      from: [{ email: 'user@example.internal' }],
      to: [{ email: 'quartz@example.internal' }],
      subject: 'QQQ, SOXL weekend movement',
      preview: 'Help to check...',
      hasAttachment: false,
    };
    const thread: Thread = { id: 't1', emailIds: ['e-sent', 'e-reply'] };
    const members = new Map<string, LightweightMember>([
      [
        'e-sent',
        {
          id: 'e-sent',
          threadId: 't1',
          from: [{ email: 'user@example.internal' }],
          to: [{ email: 'quartz@example.internal' }],
          receivedAt: '2026-12-27T08:30:00Z',
          keywords: { $seen: true },
          mailboxIds: { 'mb-sent': true },
          hasAttachment: false,
        },
      ],
      [
        'e-reply',
        {
          id: 'e-reply',
          threadId: 't1',
          from: [{ email: 'quartz@example.internal' }],
          to: [{ email: 'user@example.internal' }],
          receivedAt: '2026-12-27T08:35:00Z',
          keywords: { $seen: true },
          mailboxIds: { 'mb-inbox': true },
          hasAttachment: false,
        },
      ],
    ]);

    const summary = buildThreadSummary(sentRep, thread, members, new Set(['mb-trash', 'mb-junk']));
    expect(summary.latestFrom).toEqual([{ email: 'quartz@example.internal' }]);
    expect(summary.latestTo).toEqual([{ email: 'user@example.internal' }]);
  });

  it('ignores drafts when computing latestFrom/latestTo', () => {
    const draftRep: EmailMetadata = {
      id: 'e-draft',
      threadId: 't-draft',
      mailboxIds: { 'mb-drafts': true },
      keywords: { $draft: true, $seen: true },
      receivedAt: '2026-12-27T08:40:00Z',
      from: [{ email: 'user@example.internal' }],
      to: [{ email: 'quartz@example.internal' }],
      subject: 'Draft',
      preview: 'WIP',
      hasAttachment: false,
    };
    const thread: Thread = { id: 't-draft', emailIds: ['e-draft'] };
    const members = new Map<string, LightweightMember>([
      [
        'e-draft',
        {
          id: 'e-draft',
          threadId: 't-draft',
          from: [{ email: 'user@example.internal' }],
          to: [{ email: 'quartz@example.internal' }],
          receivedAt: '2026-12-27T08:40:00Z',
          keywords: { $draft: true, $seen: true },
          mailboxIds: { 'mb-drafts': true },
          hasAttachment: false,
        },
      ],
    ]);

    const summary = buildThreadSummary(draftRep, thread, members, new Set(['mb-trash', 'mb-junk']));
    expect(summary.latestFrom).toBeUndefined();
    expect(summary.latestTo).toBeUndefined();
  });
});

describe('Conservative quoted-text splitting', () => {
  it('collapses Gmail quote container but preserves Markdown <blockquote>', () => {
    const mdHtml = '<p>Summary:</p><blockquote><p>Important quote from docs</p></blockquote><p>Done.</p>';
    expect(splitHtmlQuotes(mdHtml).quoted).toBeNull();

    const gmailHtml = '<p>Sounds good!</p><div class="gmail_quote">On Dec 25, Quartz wrote: ...</div>';
    const split = splitHtmlQuotes(gmailHtml);
    expect(split.main).toBe('<p>Sounds good!</p>');
    expect(split.quoted).toContain('gmail_quote');
  });

  it('splits plain-text On ... wrote: reply history', () => {
    const plain = 'Thanks!\n\nOn Fri, Dec 25, 2026 Quartz wrote:\n> Previous message\n> Line 2';
    const split = splitPlainTextQuotes(plain);
    expect(split.main).toBe('Thanks!');
    expect(split.quoted).toContain('Previous message');
  });

  it('does not falsely collapse structured plain-text logs on bare From: lines', () => {
    const log = [
      'Report:',
      'From: worker-1@example.internal',
      'Status: ok',
      'From: worker-2@example.internal',
      'Status: ok',
    ].join('\n');
    expect(splitPlainTextQuotes(log)).toEqual({ main: log, quoted: null });

    const logWithLateQuote = [
      'Report:',
      'From: worker-1@example.internal',
      'Line A: ok',
      'From: worker-2@example.internal',
      'Line B: ok',
      '> trailing quote 1',
      '> trailing quote 2',
    ].join('\n');
    const splitLate = splitPlainTextQuotes(logWithLateQuote);
    expect(splitLate.main).toContain('From: worker-1@example.internal');
    expect(splitLate.main).toContain('Line B: ok');
    expect(splitLate.quoted).toBe('> trailing quote 1\n> trailing quote 2');
  });

  it('splits From: reply blocks with matching header or immediate quote context', () => {
    const withHeaders = [
      'Got it.',
      '',
      'From: Alice <alice@example.com>',
      'Sent: Mon, Dec 28, 2026 10:00 AM',
      '> Earlier message',
    ].join('\n');
    const splitHeaders = splitPlainTextQuotes(withHeaders);
    expect(splitHeaders.main).toBe('Got it.');
    expect(splitHeaders.quoted).toContain('From: Alice <alice@example.com>');

    const withDirectQuote = [
      'Agreed.',
      '',
      'From: Alice <alice@example.com>',
      '> Earlier message',
    ].join('\n');
    const splitDirect = splitPlainTextQuotes(withDirectQuote);
    expect(splitDirect.main).toBe('Agreed.');
    expect(splitDirect.quoted).toContain('> Earlier message');

    const withOriginalMarker = 'Reply\n\n-----Original Message-----\nOld body';
    const splitOrig = splitPlainTextQuotes(withOriginalMarker);
    expect(splitOrig.main).toBe('Reply');
    expect(splitOrig.quoted).toContain('Original Message');
  });

  it('handles 5,000-line plain-text logs with bare From: lines without false collapse', () => {
    const largeLog = Array.from({ length: 5000 }, (_, i) =>
      i % 2 === 0 ? `From: worker-${i}@example.internal` : `Log entry ${i}: ok`,
    ).join('\n');
    const split = splitPlainTextQuotes(largeLog);
    expect(split.quoted).toBeNull();
    expect(split.main.length).toBe(largeLog.length);
  });

  it('strips raw markdown punctuation from preview snippets', () => {
    expect(cleanPreviewSnippet('## Done — **Bottom line:** renamed `~/quartz` |---|---| ok')).toBe(
      'Done — Bottom line: renamed ~/quartz ok',
    );
  });
});

describe('Wave 2 performance & delta sync helpers', () => {
  it('LruCache evicts least-recently-used entry and refreshes recency on get()', () => {
    const cache = new LruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1); // 'a' becomes MRU, 'b' is LRU
    cache.set('c', 3); // evicts 'b'
    expect(cache.has('b')).toBe(false);
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);
    expect(cache.size).toBe(2);
  });

  it('applyMailboxDelta applies created, updated, and destroyed mailboxes in role order', () => {
    const mk = (id: string, name: string, role: string | null, unread = 0): Mailbox => ({
      id,
      name,
      parentId: null,
      role,
      sortOrder: 0,
      totalEmails: 10,
      unreadEmails: unread,
      totalThreads: 5,
      unreadThreads: unread,
    });
    const initial = [mk('m1', 'Inbox', 'inbox', 1), mk('m2', 'OldFolder', null, 0)];
    const next = applyMailboxDelta(initial, {
      created: [mk('m3', 'Sent', 'sent', 0)],
      updated: [mk('m1', 'Inbox', 'inbox', 4)],
      destroyed: ['m2'],
    });
    expect(next.map((m) => [m.id, m.unreadEmails])).toEqual([
      ['m1', 4],
      ['m3', 0],
    ]);
  });

  it('renders markdown dynamically with marked in renderMarkdownToEmailHtml', async () => {
    const html = await renderMarkdownToEmailHtml('**Bold** and `code`');
    expect(html).toContain('<strong>Bold</strong>');
    expect(html).toContain('<code>code</code>');
  });

  it('batches missing thread member chunks into a single JMAP call', async () => {
    const calls: [string, Record<string, unknown>, string][][] = [];
    const mockClient = {
      accountId: 'acc1',
      maxObjectsInGet: 2,
      call: vi.fn(async (methodCalls: [string, Record<string, unknown>, string][]) => {
        calls.push(methodCalls);
        if (calls.length === 1) {
          return {
            sessionState: 's1',
            methodResponses: [
              ['Email/query', { ids: ['e1'], total: 1, queryState: 'qs1' }, 'q'],
              [
                'Email/get',
                {
                  state: 'es1',
                  list: [
                    {
                      id: 'e1',
                      threadId: 't1',
                      mailboxIds: { mb1: true },
                      keywords: {},
                      receivedAt: '2026-12-25T10:00:00Z',
                      preview: 'hi',
                      hasAttachment: false,
                    },
                  ],
                },
                'e',
              ],
              ['Thread/get', { list: [{ id: 't1', emailIds: ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'] }] }, 't'],
            ],
          };
        }
        return {
          sessionState: 's1',
          methodResponses: methodCalls.map(([, args, tag]) => [
            'Email/get',
            {
              list: (args.ids as string[]).map((id) => ({
                id,
                threadId: 't1',
                mailboxIds: { mb1: true },
                keywords: { $seen: true },
                hasAttachment: false,
              })),
            },
            tag,
          ]),
        };
      }),
    } as unknown as JmapClient;

    const cache = new LruCache<string, LightweightMember>(100);
    const res = await fetchThreadList(mockClient, { mailboxId: 'mb1' }, [], cache, 50, 0);
    expect(calls).toHaveLength(2);
    // 5 missing members with chunkSize=2 -> 3 Email/get subcalls in a SINGLE batch
    expect(calls[1]).toHaveLength(3);
    expect(res.emailState).toBe('es1');
    expect(res.threads[0]?.visibleEmailCount).toBe(6);
  });
});

describe('Wave 3 search, routing, agent inbox & formatting helpers', () => {
  it('builds JMAP OR filter for Quick Contacts and text filter for search', () => {
    const contactFilter = buildJmapFilter({ contactEmail: 'quartz@example.internal' }, ['mb-trash', 'mb-junk']);
    expect(contactFilter).toEqual({
      operator: 'AND',
      conditions: [
        {
          operator: 'OR',
          conditions: [{ from: 'quartz@example.internal' }, { to: 'quartz@example.internal' }],
        },
        {
          operator: 'NOT',
          conditions: [{ inMailbox: 'mb-trash' }, { inMailbox: 'mb-junk' }],
        },
      ],
    });

    const searchFilter = buildJmapFilter({ searchText: '  deploy log  ' }, ['mb-trash']);
    expect(searchFilter).toEqual({
      operator: 'AND',
      conditions: [
        { text: 'deploy log' },
        { operator: 'NOT', conditions: [{ inMailbox: 'mb-trash' }] },
      ],
    });
  });

  it('encodes and decodes URL hash routes cleanly', () => {
    const mailboxes: Mailbox[] = [
      { id: 'm-in', name: 'Inbox', parentId: null, role: 'inbox', sortOrder: 0, totalEmails: 1, unreadEmails: 1, totalThreads: 1, unreadThreads: 1 },
      { id: 'm-custom', name: 'Alerts', parentId: null, role: null, sortOrder: 1, totalEmails: 1, unreadEmails: 0, totalThreads: 1, unreadThreads: 0 },
    ];

    const h1 = encodeHashRoute({ kind: 'mailbox', mailboxId: 'm-in' }, 'T-42', mailboxes);
    expect(h1).toBe('#inbox/t/T-42');
    expect(decodeHashRoute(h1, mailboxes, TEST_CONFIG)).toEqual({
      nav: { kind: 'mailbox', mailboxId: 'm-in' },
      threadId: 'T-42',
    });

    const h2 = encodeHashRoute({ kind: 'contact', email: 'quartz@example.internal', shorthand: 'quartz' }, null, mailboxes);
    expect(h2).toBe('#contact/quartz');
    expect(decodeHashRoute(h2, mailboxes, TEST_CONFIG)).toEqual({
      nav: { kind: 'contact', email: 'quartz@example.internal', shorthand: 'quartz' },
      threadId: null,
    });

    const h3 = encodeHashRoute({ kind: 'mailbox', mailboxId: 'm-custom' }, null, mailboxes);
    expect(h3).toBe('#box/m-custom');
    expect(decodeHashRoute(h3, mailboxes, TEST_CONFIG)).toEqual({
      nav: { kind: 'mailbox', mailboxId: 'm-custom' },
      threadId: null,
    });
  });

  it('formats relative timestamps and linkifies plain-text URLs safely', () => {
    const now = new Date('2026-12-26T12:00:00Z');
    expect(formatListTime('2026-12-26T11:59:30Z', now)).toBe('just now');
    expect(formatListTime('2026-12-26T11:55:00Z', now)).toBe('5m ago');
    expect(formatListTime('2026-12-26T09:30:00Z', now)).toBe('2h ago');
    expect(formatListTime('not-a-date', now)).toBe('');

    const earlierSameDay = new Date(now.getTime() - 8 * 60 * 60_000);
    const sameDayIso = earlierSameDay.toISOString();
    expect(formatListTime(sameDayIso, now)).toBe(
      new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(earlierSameDay),
    );

    const sameYearIso = '2026-03-15T12:00:00Z';
    expect(formatListTime(sameYearIso, now)).toBe(
      new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(sameYearIso)),
    );

    const prevYearIso = '2025-11-01T12:00:00Z';
    expect(formatListTime(prevYearIso, now)).toBe(
      new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(
        new Date(prevYearIso),
      ),
    );

    expect(formatFullDateTime('not-a-date')).toBe('');
    expect(formatFullDateTime(prevYearIso)).toBe(
      new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(prevYearIso)),
    );

    const segments = linkifyPlainText('Check https://example.com/path_(1), and http://test.dev/ok.');
    expect(segments).toEqual([
      'Check ',
      { url: 'https://example.com/path_(1)', label: 'https://example.com/path_(1)' },
      ', and ',
      { url: 'http://test.dev/ok', label: 'http://test.dev/ok' },
      '.',
    ]);
  });
});
