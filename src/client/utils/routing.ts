import type { ClientConfig } from '../../shared/config-types.js';
import type { Mailbox } from '../../shared/jmap-types.js';
import { isWorkflowStatus } from '../../shared/workflow.js';
import type { NavTarget } from '../state/useMailApp.js';

const KNOWN_ROLES = new Set(['inbox', 'sent', 'drafts', 'archive', 'junk', 'trash']);

export function encodeHashRoute(
  nav: NavTarget | null,
  activeThreadId: string | null,
  mailboxes: Mailbox[],
): string {
  let navPart = 'inbox';
  if (nav?.kind === 'starred') {
    navPart = 'starred';
  } else if (nav?.kind === 'workflow') {
    navPart = `status/${encodeURIComponent(nav.status)}`;
  } else if (nav?.kind === 'contact') {
    navPart = `contact/${encodeURIComponent(nav.shorthand)}`;
  } else if (nav?.kind === 'mailbox') {
    const mb = mailboxes.find((m) => m.id === nav.mailboxId);
    if (mb?.role && KNOWN_ROLES.has(mb.role)) {
      navPart = mb.role;
    } else {
      navPart = `box/${encodeURIComponent(nav.mailboxId)}`;
    }
  }
  if (activeThreadId) {
    return `#${navPart}/t/${encodeURIComponent(activeThreadId)}`;
  }
  return `#${navPart}`;
}

export function decodeHashRoute(
  hash: string,
  mailboxes: Mailbox[],
  config: ClientConfig,
): { nav: NavTarget | null; threadId: string | null } {
  const cleaned = hash.replace(/^#\/?/, '').trim();
  if (!cleaned) return { nav: null, threadId: null };

  const threadMarker = '/t/';
  const threadIdx = cleaned.indexOf(threadMarker);
  const navRaw = threadIdx >= 0 ? cleaned.slice(0, threadIdx) : cleaned;
  const threadId = threadIdx >= 0 ? safeDecode(cleaned.slice(threadIdx + threadMarker.length)) : null;

  let nav: NavTarget | null = null;
  if (navRaw === 'starred') {
    nav = { kind: 'starred' };
  } else if (navRaw.startsWith('status/')) {
    const status = safeDecode(navRaw.slice('status/'.length));
    if (isWorkflowStatus(status)) {
      nav = { kind: 'workflow', status };
    }
  } else if (navRaw.startsWith('contact/')) {
    const shorthand = safeDecode(navRaw.slice('contact/'.length));
    const alias = config.aliases.find((a) => a.shorthand.toLowerCase() === shorthand.toLowerCase());
    if (alias) {
      nav = { kind: 'contact', email: alias.email, shorthand: alias.shorthand };
    }
  } else if (navRaw.startsWith('box/')) {
    const id = safeDecode(navRaw.slice('box/'.length));
    if (mailboxes.some((m) => m.id === id)) {
      nav = { kind: 'mailbox', mailboxId: id };
    }
  } else if (KNOWN_ROLES.has(navRaw)) {
    const mb = mailboxes.find((m) => m.role === navRaw);
    if (mb) nav = { kind: 'mailbox', mailboxId: mb.id };
  }

  return { nav, threadId: threadId || null };
}

function safeDecode(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}
