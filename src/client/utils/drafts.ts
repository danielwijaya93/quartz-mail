import type { EmailAddress } from '../../shared/jmap-types.js';

export interface SavedDraft {
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  body: string;
  /** JMAP id of the server-side Drafts-mailbox copy, once saved. */
  serverDraftId?: string;
  updatedAt: number;
}

const DRAFT_PREFIX = 'qm-draft:';

function storageKey(key: string): string {
  return `${DRAFT_PREFIX}${key}`;
}

export function loadSavedDraft(key: string): SavedDraft | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(storageKey(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedDraft>;
    if (!parsed || typeof parsed !== 'object') return null;
    const body = typeof parsed.body === 'string' ? parsed.body : '';
    const subject = typeof parsed.subject === 'string' ? parsed.subject : '';
    const to = Array.isArray(parsed.to) ? parsed.to.filter((a) => typeof a?.email === 'string') : [];
    const cc = Array.isArray(parsed.cc) ? parsed.cc.filter((a) => typeof a?.email === 'string') : [];
    if (!body.trim() && !subject.trim() && to.length === 0 && cc.length === 0) {
      return null;
    }
    return {
      to,
      cc,
      subject,
      body,
      ...(typeof parsed.serverDraftId === 'string' && parsed.serverDraftId
        ? { serverDraftId: parsed.serverDraftId }
        : {}),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveDraftToStorage(key: string, draft: Omit<SavedDraft, 'updatedAt'>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const isEmpty =
      !draft.body.trim() && !draft.subject.trim() && draft.to.length === 0 && draft.cc.length === 0;
    if (isEmpty) {
      window.localStorage.removeItem(storageKey(key));
      return;
    }
    const payload: SavedDraft = { ...draft, updatedAt: Date.now() };
    window.localStorage.setItem(storageKey(key), JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

export function clearSavedDraft(key: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(storageKey(key));
  } catch {
    // Ignore
  }
}
