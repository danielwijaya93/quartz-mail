import { describe, expect, it } from 'vitest';
import { buildJmapFilter, buildThreadSummary } from '../src/client/jmap/queries.js';
import { decodeHashRoute, encodeHashRoute } from '../src/client/utils/routing.js';
import { isProgressDraft, parseProgressDraftBody } from '../src/shared/progress.js';
import {
  applyWorkflowStatusToKeywords,
  buildWorkflowKeywordPatch,
  extractWorkflowStatus,
  isWorkflowStatus,
} from '../src/shared/workflow.js';
import type { ClientConfig } from '../src/shared/config-types.js';
import type { EmailMetadata, Mailbox } from '../src/shared/jmap-types.js';

describe('workflow status keywords', () => {
  it('validates the 4 supported qz-* keywords', () => {
    expect(isWorkflowStatus('qz-running')).toBe(true);
    expect(isWorkflowStatus('qz-needs-approval')).toBe(true);
    expect(isWorkflowStatus('qz-done')).toBe(true);
    expect(isWorkflowStatus('qz-error')).toBe(true);
    expect(isWorkflowStatus('qz-waiting')).toBe(false);
    expect(isWorkflowStatus('$qz-running')).toBe(false);
  });

  it('extracts workflow status with deterministic priority across thread members', () => {
    expect(extractWorkflowStatus([{ keywords: { $seen: true } }])).toBeNull();
    expect(extractWorkflowStatus([{ keywords: { 'qz-done': true } }])).toBe('qz-done');
    expect(
      extractWorkflowStatus([
        { keywords: { 'qz-done': true } },
        { keywords: { 'qz-running': true } },
      ]),
    ).toBe('qz-running');
    expect(
      extractWorkflowStatus([
        { keywords: { 'qz-running': true } },
        { keywords: { 'qz-needs-approval': true } },
      ]),
    ).toBe('qz-needs-approval');
    expect(
      extractWorkflowStatus([
        { keywords: { 'qz-done': true } },
        { keywords: { 'qz-error': true } },
      ]),
    ).toBe('qz-error');
  });

  it('builds a mutually exclusive JMAP Email/set patch across all thread emails', () => {
    const patch = buildWorkflowKeywordPatch(['e1', 'e2'], 'e2', 'qz-needs-approval');
    expect(patch).toEqual({
      e1: {
        'keywords/qz-running': null,
        'keywords/qz-needs-approval': null,
        'keywords/qz-done': null,
        'keywords/qz-error': null,
      },
      e2: {
        'keywords/qz-running': null,
        'keywords/qz-needs-approval': true,
        'keywords/qz-done': null,
        'keywords/qz-error': null,
      },
    });

    const cleared = buildWorkflowKeywordPatch(['e1', 'e2'], 'e2', null);
    expect(cleared['e2']?.['keywords/qz-needs-approval']).toBeNull();
  });

  it('preserves standard keywords when applying workflow status locally', () => {
    const next = applyWorkflowStatusToKeywords(
      { $seen: true, $flagged: true, 'qz-running': true },
      'qz-done',
    );
    expect(next).toEqual({ $seen: true, $flagged: true, 'qz-done': true });

    const cleared = applyWorkflowStatusToKeywords(next, null);
    expect(cleared).toEqual({ $seen: true, $flagged: true });
  });

  it('builds JMAP filter and thread summary for workflow status', () => {
    const filter = buildJmapFilter({ workflowStatus: 'qz-needs-approval' }, ['mb-trash']);
    expect(filter).toEqual({
      operator: 'AND',
      conditions: [
        { hasKeyword: 'qz-needs-approval' },
        { operator: 'NOT', conditions: [{ inMailbox: 'mb-trash' }] },
      ],
    });

    const rep: EmailMetadata = {
      id: 'e1',
      threadId: 't1',
      mailboxIds: { 'mb-inbox': true },
      keywords: { $seen: true, 'qz-running': true },
      receivedAt: '2026-12-30T10:00:00Z',
      subject: 'Test task',
      preview: 'Working on it',
      hasAttachment: false,
    };
    const summary = buildThreadSummary(rep, undefined, new Map(), new Set());
    expect(summary.workflowStatus).toBe('qz-running');
  });

  it('encodes and decodes workflow hash routes', () => {
    const mailboxes: Mailbox[] = [];
    const config: ClientConfig = {
      accountEmail: 'user@example.com',
      defaultDomain: 'example.com',
      basePath: '',
      aliases: [],
    };

    const hash = encodeHashRoute({ kind: 'workflow', status: 'qz-needs-approval' }, 'T42', mailboxes);
    expect(hash).toBe('#status/qz-needs-approval/t/T42');

    expect(decodeHashRoute(hash, mailboxes, config)).toEqual({
      nav: { kind: 'workflow', status: 'qz-needs-approval' },
      threadId: 'T42',
    });

    expect(decodeHashRoute('#status/invalid', mailboxes, config)).toEqual({
      nav: null,
      threadId: null,
    });
  });

  it('identifies and parses live progress drafts including safe sudo approval URLs', () => {
    expect(isProgressDraft({ keywords: { $draft: true, 'qz-progress': true } })).toBe(true);
    expect(isProgressDraft({ keywords: { $draft: true } })).toBe(false);
    expect(isProgressDraft({ keywords: { 'qz-progress': true } })).toBe(false);

    const parsed = parseProgressDraftBody(`
      Agent: Agy
      Status: Waiting for sudo approval
      - [x] Built quartz-mail binary
      - [>] Installing /usr/local/bin/quartz-mail
      - [!] Previous attempt failed
      - [ ] Restart quartz-mail.service
      Approval: https://sudo.example.com/approve/req-123
      Binary: /usr/bin/install
      Reason: Install updated binary
      Extra note line
    `);

    expect(parsed.agentName).toBe('Agy');
    expect(parsed.statusLine).toBe('Waiting for sudo approval');
    expect(parsed.steps).toEqual([
      { state: 'done', text: 'Built quartz-mail binary' },
      { state: 'active', text: 'Installing /usr/local/bin/quartz-mail' },
      { state: 'error', text: 'Previous attempt failed' },
      { state: 'pending', text: 'Restart quartz-mail.service' },
    ]);
    expect(parsed.approval).toEqual({
      url: 'https://sudo.example.com/approve/req-123',
      binary: '/usr/bin/install',
      reason: 'Install updated binary',
      expiresAt: undefined,
    });
    expect(parsed.notes).toEqual(['Extra note line']);

    const unsafe = parseProgressDraftBody('Approval: javascript:alert(1)');
    expect(unsafe.approval).toBeUndefined();
  });
});
