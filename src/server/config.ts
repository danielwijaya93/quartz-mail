import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ContactAlias } from '../shared/config-types.js';

export interface ServerConfig {
  port: number;
  host: string;
  basePath: string;
  stalwartInternalUrl: string;
  jmapUsername: string;
  jmapPassword: string;
  defaultDomain: string;
  aliases: ContactAlias[];
  clientDistDir: string;
}

const DEFAULT_ALIASES: ContactAlias[] = [
  { shorthand: 'quartz', email: 'quartz@example.internal', label: 'Quartz', color: '#6366f1' },
  { shorthand: 'macmini', email: 'macmini@example.internal', label: 'Mac Mini', color: '#0ea5e9' },
  { shorthand: 'me', email: 'user@example.internal', label: 'me', color: '#10b981' },
];

export function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? '/mail').trim();
  if (!trimmed || trimmed === '/') return '';
  return '/' + trimmed.replace(/^\/+|\/+$/g, '');
}

export function parseAliases(raw: string | undefined, accountEmail: string, defaultDomain: string): ContactAlias[] {
  if (!raw?.trim()) {
    return DEFAULT_ALIASES.map((a) =>
      a.shorthand === 'me'
        ? { ...a, email: accountEmail }
        : a.email.includes('@')
          ? a
          : { ...a, email: `${a.shorthand}@${defaultDomain}` },
    );
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is ContactAlias => typeof item?.shorthand === 'string' && typeof item?.email === 'string')
        .map((item) => ({
          shorthand: item.shorthand.trim().toLowerCase(),
          email: item.email.trim().toLowerCase(),
          label: item.label?.trim() || item.shorthand.trim(),
          color: item.color?.trim(),
        }));
    }
  } catch {
    // Support simple comma-separated format: "quartz:quartz@example.internal,macmini:macmini@example.internal"
    return raw
      .split(',')
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => {
        const [shortRaw, emailRaw] = pair.split(':');
        const shorthand = (shortRaw ?? '').trim().toLowerCase();
        const email = (emailRaw ?? `${shorthand}@${defaultDomain}`).trim().toLowerCase();
        return { shorthand, email, label: shorthand };
      })
      .filter((a) => a.shorthand.length > 0);
  }
  return DEFAULT_ALIASES;
}

export function loadServerConfig(): ServerConfig {
  const port = Number.parseInt(process.env.PORT ?? '8505', 10) || 8505;
  const host = process.env.HOST ?? '127.0.0.1';
  const basePath = normalizeBasePath(process.env.BASE_PATH ?? '/mail');
  const stalwartInternalUrl = (process.env.STALWART_INTERNAL_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
  const jmapUsername = (process.env.QUARTZ_MAIL_USERNAME ?? 'user@example.internal').trim();
  const defaultDomain = (
    process.env.QUARTZ_MAIL_DEFAULT_DOMAIN ??
    (jmapUsername.includes('@') ? jmapUsername.split('@')[1] : 'example.internal')
  )!.trim();

  let jmapPassword = (process.env.QUARTZ_MAIL_PASSWORD ?? '').trim();
  const passwordFile = process.env.QUARTZ_MAIL_PASSWORD_FILE?.trim();
  if (!jmapPassword && passwordFile) {
    jmapPassword = readFileSync(passwordFile, 'utf8').trim();
  }

  if (!jmapPassword) {
    throw new Error(
      'Missing JMAP password: set QUARTZ_MAIL_PASSWORD_FILE (recommended, 0600) or QUARTZ_MAIL_PASSWORD.',
    );
  }

  const aliases = parseAliases(process.env.QUARTZ_MAIL_ALIASES, jmapUsername, defaultDomain);
  const clientDistDir = resolve(process.env.CLIENT_DIST_DIR ?? 'dist/client');

  return {
    port,
    host,
    basePath,
    stalwartInternalUrl,
    jmapUsername,
    jmapPassword,
    defaultDomain,
    aliases,
    clientDistDir,
  };
}
