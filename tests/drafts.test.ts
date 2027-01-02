import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearSavedDraft,
  getVisibleThreadEmails,
  loadSavedDraft,
  newComposeDraftKey,
  saveDraftToStorage,
} from '../src/client/utils/drafts.js';

function installLocalStorage(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
  });
  return store;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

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

  it('scopes draft hiding to hideDraftIds when hideDrafts is false', () => {
    const multiDraftThread = [
      email('inbound-1'),
      email('draft-a', { $draft: true }),
      email('draft-b', { $draft: true }),
    ];
    expect(
      getVisibleThreadEmails(multiDraftThread, {
        hideDrafts: false,
        hideDraftIds: ['draft-a'],
      }).map((e) => e.id),
    ).toEqual(['inbound-1', 'draft-b']);

    expect(
      getVisibleThreadEmails(multiDraftThread, {
        hideDrafts: false,
        hideDraftIds: ['draft-a', 'draft-a-replaced', 'inbound-1'],
      }).map((e) => e.id),
    ).toEqual(['inbound-1', 'draft-b']);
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

describe('newComposeDraftKey (multiple new-mail drafts)', () => {
  it('generates a distinct key for every new composition', () => {
    const a = newComposeDraftKey();
    const b = newComposeDraftKey();
    expect(a).toMatch(/^new-/);
    expect(b).toMatch(/^new-/);
    expect(a).not.toBe(b);
    expect(a).not.toBe('new');
  });

  it('isolates saved drafts per key, so Compose never resumes another draft', () => {
    installLocalStorage();
    const keyA = newComposeDraftKey();
    const keyB = newComposeDraftKey();
    saveDraftToStorage(keyA, {
      to: [{ name: null, email: 'a@example.com' }],
      cc: [],
      subject: 'Draft A',
      body: 'body A',
      serverDraftId: 'server-a',
    });

    expect(loadSavedDraft(keyA)?.subject).toBe('Draft A');
    expect(loadSavedDraft(keyA)?.serverDraftId).toBe('server-a');
    expect(loadSavedDraft(keyB)).toBeNull();

    clearSavedDraft(keyA);
    expect(loadSavedDraft(keyA)).toBeNull();
  });
});
