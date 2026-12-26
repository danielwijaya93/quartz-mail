import type { ClientConfig, ContactAlias } from '../../shared/config-types.js';
import type { EmailAddress } from '../../shared/jmap-types.js';

const AVATAR_PALETTE = [
  '#6366f1',
  '#0ea5e9',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#8b5cf6',
  '#14b8a6',
  '#f97316',
];

function hashColor(input: string): string {
  let h = 0;
  for (let i = 0; i < input.length; i++) {
    h = (h * 31 + input.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length] ?? '#6366f1';
}

export interface DisplayContact {
  shorthand: string;
  email: string;
  initial: string;
  color: string;
  isSelf: boolean;
}

export function resolveDisplayContact(addr: EmailAddress | undefined | null, config: ClientConfig): DisplayContact {
  const rawEmail = (addr?.email ?? '').trim().toLowerCase();
  const isSelf = rawEmail === config.accountEmail.toLowerCase();

  const alias = config.aliases.find((a) => a.email.toLowerCase() === rawEmail);
  if (alias) {
    const label = isSelf ? 'me' : alias.shorthand;
    return {
      shorthand: label,
      email: rawEmail,
      initial: (alias.label ?? alias.shorthand).slice(0, 1).toUpperCase(),
      color: alias.color || hashColor(rawEmail),
      isSelf,
    };
  }

  if (isSelf) {
    return {
      shorthand: 'me',
      email: rawEmail,
      initial: 'M',
      color: '#10b981',
      isSelf: true,
    };
  }

  // If on the default domain (e.g. foo@example.com), show bare local-part as shorthand
  const domainSuffix = `@${config.defaultDomain.toLowerCase()}`;
  if (rawEmail.endsWith(domainSuffix)) {
    const local = rawEmail.slice(0, -domainSuffix.length);
    return {
      shorthand: local,
      email: rawEmail,
      initial: local.slice(0, 1).toUpperCase() || '?',
      color: hashColor(rawEmail),
      isSelf: false,
    };
  }

  const displayName = addr?.name?.trim() || rawEmail.split('@')[0] || rawEmail || 'Unknown';
  return {
    shorthand: displayName,
    email: rawEmail,
    initial: displayName.slice(0, 1).toUpperCase() || '?',
    color: hashColor(rawEmail || displayName),
    isSelf: false,
  };
}

/**
 * Expands a single shorthand token or email address into a full email address.
 * Examples:
 *  - "quartz" -> "quartz@example.com" (via alias or defaultDomain)
 *  - "macmini" -> "macmini@example.com"
 *  - "user@example.com" -> "user@example.com"
 *  - "Name <user@example.com>" -> "user@example.com"
 */
export function expandRecipientToken(token: string, config: ClientConfig): EmailAddress | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  // Handle "Display Name <email@host>"
  const angleMatch = trimmed.match(/^(?:"?([^"<]+?)"?\s*)?<([^>\s]+@[^>\s]+)>$/);
  if (angleMatch) {
    const name = angleMatch[1]?.trim() || null;
    const email = angleMatch[2]!.trim().toLowerCase();
    return { name, email };
  }

  const lower = trimmed.toLowerCase();
  const alias = config.aliases.find((a) => a.shorthand.toLowerCase() === lower);
  if (alias) {
    return { name: alias.label ?? alias.shorthand, email: alias.email.toLowerCase() };
  }

  if (lower.includes('@')) {
    return { email: lower };
  }

  // Bare username -> expand with defaultDomain if it looks like a valid local-part
  if (/^[a-z0-9._+-]+$/i.test(lower)) {
    return { email: `${lower}@${config.defaultDomain.toLowerCase()}` };
  }

  return null;
}

export function parseRecipientList(input: string, config: ClientConfig): EmailAddress[] {
  const seen = new Set<string>();
  const out: EmailAddress[] = [];
  for (const raw of input.split(/[,;\n]+/)) {
    const resolved = expandRecipientToken(raw, config);
    if (resolved && !seen.has(resolved.email)) {
      seen.add(resolved.email);
      out.push(resolved);
    }
  }
  return out;
}

export function getQuickAliases(config: ClientConfig): ContactAlias[] {
  return config.aliases.filter((a) => a.email.toLowerCase() !== config.accountEmail.toLowerCase());
}

/**
 * Returns the configured quick alias when the latest message was sent by `me`
 * to a configured agent/contact alias (so the UI can display an "Awaiting reply" badge).
 */
export function getAwaitingReplyAlias(
  from: EmailAddress[] | null | undefined,
  to: EmailAddress[] | null | undefined,
  config: ClientConfig,
): ContactAlias | null {
  const senderEmail = from?.[0]?.email?.trim().toLowerCase();
  if (!senderEmail || senderEmail !== config.accountEmail.toLowerCase()) {
    return null;
  }
  const quick = getQuickAliases(config);
  if (quick.length === 0 || !to || to.length === 0) return null;
  for (const recipient of to) {
    const email = recipient.email?.trim().toLowerCase();
    const match = quick.find((a) => a.email.toLowerCase() === email);
    if (match) return match;
  }
  return null;
}
