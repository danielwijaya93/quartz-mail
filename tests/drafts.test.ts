import { describe, expect, it } from 'vitest';
import { getVisibleThreadEmails } from '../src/client/utils/drafts.js';

const email = (id: string, keywords: Record<string, boolean> = {}) => ({ id, keywords });

const thread = [
  email('inbound-1'),
  email('inbound-2', { $seen: true }),
  email('autosaved-draft', { $draft: true, $seen: true }),
];

describe('getVisibleThreadEmails (hide autosaved draft while inline composing)', () => {
  it('hides $draft cards while the inline composer is open', () => {
    expect(getVisibleThreadEmails(thread, { hideDrafts: true }).map((e) => e.id)).toEqual([
      'inbound-1',
      'inbound-2',
    ]);
  });

  it('keeps $draft cards visible when no composer is open (Edit draft affordance)', () => {
    expect(getVisibleThreadEmails(thread, { hideDrafts: false }).map((e) => e.id)).toEqual([
      'inbound-1',
      'inbound-2',
      'autosaved-draft',
    ]);
  });

  it('does not mutate the source list and handles empty threads', () => {
    const copy = [...thread];
    getVisibleThreadEmails(thread, { hideDrafts: true });
    expect(thread).toEqual(copy);
    expect(getVisibleThreadEmails([], { hideDrafts: true })).toEqual([]);
    expect(
      getVisibleThreadEmails([email('only-draft', { $draft: true })], { hideDrafts: true }),
    ).toEqual([]);
  });
});
