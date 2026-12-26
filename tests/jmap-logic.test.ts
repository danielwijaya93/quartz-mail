import { describe, expect, it } from 'vitest';
import type { ClientConfig } from '../src/shared/config-types.js';
import type { EmailFull, EmailMetadata, Thread } from '../src/shared/jmap-types.js';
import {
  buildDraftAndSubmissionCalls,
  buildForwardContent,
  buildThreadingHeaders,
  computeReplyRecipients,
  stripAngleBrackets,
  stripHtmlToText,
} from '../src/client/jmap/compose.js';
import { buildThreadSummary, type LightweightMember } from '../src/client/jmap/queries.js';
import { expandRecipientToken, parseRecipientList, resolveDisplayContact } from '../src/client/utils/contacts.js';
import { cleanPreviewSnippet } from '../src/client/utils/format.js';
import { splitHtmlQuotes, splitPlainTextQuotes } from '../src/client/utils/quotes.js';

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

    expect(calls[1]![0]).toBe('EmailSubmission/set');
    const onSuccess = calls[1]![1].onSuccessUpdateEmail as Record<string, Record<string, unknown>>;
    expect(onSuccess['#sub']).toEqual({
      mailboxIds: { 'mb-sent': true },
      'keywords/$draft': null,
      'keywords/$seen': true,
    });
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

  it('strips raw markdown punctuation from preview snippets', () => {
    expect(cleanPreviewSnippet('## Done — **Bottom line:** renamed `~/quartz` |---|---| ok')).toBe(
      'Done — Bottom line: renamed ~/quartz ok',
    );
  });
});
