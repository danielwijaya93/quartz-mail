import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ContactAlias } from '../shared/config-types.js';

export const APP_VERSION = '0.3.2';

export interface ServerConfig {
  port: number;
  host: string;
  basePath: string;
  stalwartInternalUrl: string;
  jmapUsername: string;
  jmapPassword: string;
  allowedTailnetUsers: string[];
  tailnetUserHeader: string;
  defaultDomain: string;
  aliases: ContactAlias[];
  clientDistDir: string;
}

const DEFAULT_ALIASES: ContactAlias[] = [
  { shorthand: 'quartz', email: 'quartz@example.com', label: 'Quartz', color: '#6366f1' },
  { shorthand: 'me', email: 'user@example.com', label: 'me', color: '#10b981' },
];

const KNOWN_ALIAS_STYLES: Record<string, { label: string; color: string }> = {
  quartz: { label: 'Quartz', color: '#6366f1' },
  agy: { label: 'Agy', color: '#f59e0b' },
  macmini: { label: 'Mac Mini', color: '#0ea5e9' },
  me: { label: 'me', color: '#10b981' },
};

export const TAILNET_USER_HEADER = 'tailscale-user-login';

export function parseAllowedTailnetUsers(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const user = part.trim().toLowerCase();
    if (user) seen.add(user);
  }
  return [...seen];
}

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
    return raw
      .split(',')
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => {
        const [shortRaw, emailRaw] = pair.split(':');
        const shorthand = (shortRaw ?? '').trim().toLowerCase();
        const email = (emailRaw ?? `${shorthand}@${defaultDomain}`).trim().toLowerCase();
        const style = KNOWN_ALIAS_STYLES[shorthand];
        return {
          shorthand,
          email,
          label: style?.label ?? shorthand,
          ...(style?.color ? { color: style.color } : {}),
        };
      })
      .filter((a) => a.shorthand.length > 0);
  }
  return DEFAULT_ALIASES;
}

export interface CliFlags {
  host?: string;
  port?: string;
  basePath?: string;
  stalwartUrl?: string;
  username?: string;
  passwordFile?: string;
  allowedTailnetUsers?: string;
  defaultDomain?: string;
  aliases?: string;
  help?: boolean;
  version?: boolean;
}

export function parseCliArgs(argv: string[]): CliFlags {
  const flags: CliFlags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '-v' || arg === '--version') {
      flags.version = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (val === undefined) continue;
      switch (key) {
        case 'host':
          flags.host = val;
          break;
        case 'port':
          flags.port = val;
          break;
        case 'base-path':
          flags.basePath = val;
          break;
        case 'stalwart-url':
        case 'jmap-url':
          flags.stalwartUrl = val;
          break;
        case 'username':
          flags.username = val;
          break;
        case 'password-file':
          flags.passwordFile = val;
          break;
        case 'default-domain':
          flags.defaultDomain = val;
          break;
        case 'aliases':
          flags.aliases = val;
          break;
        case 'allowed-tailnet-users':
          flags.allowedTailnetUsers = val;
          break;
      }
    }
  }
  return flags;
}

export function formatHelpText(): string {
  return `quartz-mail v${APP_VERSION} — Modern Gmail-style JMAP webmail for Stalwart

Usage:
  quartz-mail [options]

Options:
  --host <addr>             Bind address (default: HOST or 127.0.0.1)
  --port <num>              Listen port (default: PORT or 8505)
  --base-path <path>        URL base path (default: BASE_PATH or /mail)
  --stalwart-url <url>      Upstream JMAP server URL (default: STALWART_INTERNAL_URL or http://127.0.0.1:8080)
  --username <email>        JMAP account email (default: QUARTZ_MAIL_USERNAME; required in practice - set it explicitly)
  --password-file <path>    Path to 0600 password file (default: QUARTZ_MAIL_PASSWORD_FILE)
  --default-domain <dom>    Default shorthand domain (default: domain of --username)
  --aliases <spec>          JSON array or comma-separated short:email aliases
  --allowed-tailnet-users   Comma-separated Tailscale logins allowed to use the BFF (default: QUARTZ_MAIL_ALLOWED_TAILNET_USERS; empty = tailnet-auto, any tailnet device can act as --username)
  -v, --version             Print version and exit
  -h, --help                Show this help and exit
`;
}

export function loadServerConfig(argv: string[] = process.argv.slice(2)): ServerConfig {
  const cli = parseCliArgs(argv);
  if (cli.version) {
    console.log(APP_VERSION);
    process.exit(0);
  }
  if (cli.help) {
    console.log(formatHelpText());
    process.exit(0);
  }

  const port = Number.parseInt(cli.port ?? process.env.PORT ?? '8505', 10) || 8505;
  const host = cli.host ?? process.env.HOST ?? '127.0.0.1';
  const basePath = normalizeBasePath(cli.basePath ?? process.env.BASE_PATH ?? '/mail');
  const stalwartInternalUrl = (
    cli.stalwartUrl ??
    process.env.STALWART_INTERNAL_URL ??
    'http://127.0.0.1:8080'
  ).replace(/\/+$/, '');
  const jmapUsername = (cli.username ?? process.env.QUARTZ_MAIL_USERNAME ?? 'user@example.com').trim();
  const defaultDomain = (
    cli.defaultDomain ??
    process.env.QUARTZ_MAIL_DEFAULT_DOMAIN ??
    (jmapUsername.includes('@') ? jmapUsername.split('@')[1] : 'example.com')
  )!.trim();

  let jmapPassword = (process.env.QUARTZ_MAIL_PASSWORD ?? '').trim();
  if (jmapPassword) {
    console.warn(
      'WARNING: QUARTZ_MAIL_PASSWORD is set in the environment. Prefer a 0600 password file (--password-file / QUARTZ_MAIL_PASSWORD_FILE) so the secret does not leak via process listings or unit files.',
    );
  }
  const passwordFile = (cli.passwordFile ?? process.env.QUARTZ_MAIL_PASSWORD_FILE)?.trim();
  if (!jmapPassword && passwordFile) {
    const st = statSync(passwordFile);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(
        `Password file ${passwordFile} has loose permissions (${(st.mode & 0o777).toString(8).padStart(3, '0')}); run: chmod 600 ${passwordFile}`,
      );
    }
    jmapPassword = readFileSync(passwordFile, 'utf8').trim();
  }

  if (!jmapPassword) {
    throw new Error(
      'Missing JMAP password: pass --password-file <path> or set QUARTZ_MAIL_PASSWORD_FILE (0600) or QUARTZ_MAIL_PASSWORD.',
    );
  }

  const aliases = parseAliases(cli.aliases ?? process.env.QUARTZ_MAIL_ALIASES, jmapUsername, defaultDomain);
  const clientDistDir = resolve(process.env.CLIENT_DIST_DIR ?? 'dist/client');

  return {
    port,
    host,
    basePath,
    stalwartInternalUrl,
    jmapUsername,
    jmapPassword,
    allowedTailnetUsers: parseAllowedTailnetUsers(
      cli.allowedTailnetUsers ?? process.env.QUARTZ_MAIL_ALLOWED_TAILNET_USERS,
    ),
    tailnetUserHeader: TAILNET_USER_HEADER,
    defaultDomain,
    aliases,
    clientDistDir,
  };
}
