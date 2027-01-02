import type { BootstrapResponse, JmapSession } from '../../shared/config-types.js';
import {
  JMAP_CORE,
  JMAP_MAIL,
  JMAP_SUBMISSION,
  type Identity,
  type JmapResponse,
  type Mailbox,
} from '../../shared/jmap-types.js';

const DEFAULT_CALL_TIMEOUT_MS = 20_000;

export type MailboxChangesResult =
  | { cannotCalculateChanges: true }
  | {
      cannotCalculateChanges: false;
      newState: string;
      hasMoreChanges: boolean;
      created: Mailbox[];
      updated: Mailbox[];
      destroyed: string[];
    };

export type EmailChangesResult =
  | { cannotCalculateChanges: true }
  | {
      cannotCalculateChanges: false;
      newState: string;
      hasMoreChanges: boolean;
      created: string[];
      updated: string[];
      destroyed: string[];
    };

export type EmailQueryChangesResult =
  | { cannotCalculateChanges: true }
  | {
      cannotCalculateChanges: false;
      oldQueryState: string;
      newQueryState: string;
      total?: number;
      removed: string[];
      added: { id: string; index: number }[];
    };

const MAX_EMAIL_CHANGES_PAGES = 20;

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError' || err.name === 'TimeoutError'
    : err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

export { isAbortError };

function combineSignalWithTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export function applyMailboxDelta(
  current: Mailbox[],
  delta: { created: Mailbox[]; updated: Mailbox[]; destroyed: string[] },
): Mailbox[] {
  const destroyedSet = new Set(delta.destroyed);
  const byId = new Map<string, Mailbox>();
  for (const mb of current) {
    if (!destroyedSet.has(mb.id)) {
      byId.set(mb.id, mb);
    }
  }
  for (const mb of delta.created) {
    byId.set(mb.id, mb);
  }
  for (const mb of delta.updated) {
    byId.set(mb.id, mb);
  }
  return sortMailboxes([...byId.values()]);
}

export class JmapError extends Error {
  constructor(
    message: string,
    public readonly type?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'JmapError';
  }
}

export class JmapClient {
  public readonly session: JmapSession;
  public readonly accountId: string;
  public readonly maxObjectsInGet: number;

  constructor(session: JmapSession) {
    this.session = session;
    const primary = session.primaryAccounts[JMAP_MAIL] ?? Object.keys(session.accounts)[0];
    if (!primary) {
      throw new JmapError('JMAP session has no mail account');
    }
    this.accountId = primary;
    const coreCap = session.capabilities[JMAP_CORE] as { maxObjectsInGet?: number } | undefined;
    const serverMax = coreCap?.maxObjectsInGet;
    this.maxObjectsInGet =
      typeof serverMax === 'number' && Number.isFinite(serverMax) && serverMax > 0
        ? Math.floor(serverMax)
        : 200;
  }

  /**
   * Executes a JMAP method call batch. Never auto-retries to guarantee mutating `/set` idempotency.
   */
  async call(
    methodCalls: [string, Record<string, unknown>, string][],
    using: string[] = [JMAP_CORE, JMAP_MAIL],
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    throwOnMethodError = true,
  ): Promise<JmapResponse> {
    const res = await fetch(this.session.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ using, methodCalls }),
      signal: combineSignalWithTimeout(signal, timeoutMs),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new JmapError(`JMAP HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    const data = (await res.json()) as JmapResponse;
    if (throwOnMethodError) {
      for (const [name, payload] of data.methodResponses) {
        if (name === 'error') {
          throw new JmapError(
            `JMAP error: ${String(payload.type ?? 'unknown')} ${String(payload.description ?? '')}`.trim(),
            String(payload.type ?? 'unknown'),
            payload,
          );
        }
      }
    }
    return data;
  }

  async fetchMailboxes(signal?: AbortSignal): Promise<{
    mailboxes: Mailbox[];
    mailboxState: string;
  }> {
    const res = await this.call([['Mailbox/get', { accountId: this.accountId }, 'mb']], [JMAP_CORE, JMAP_MAIL], signal);
    const mbResp = res.methodResponses.find((r) => r[2] === 'mb')?.[1] as
      | { list?: Mailbox[]; state?: string }
      | undefined;
    return {
      mailboxes: sortMailboxes(mbResp?.list ?? []),
      mailboxState: mbResp?.state ?? '',
    };
  }

  async fetchMailboxesAndIdentities(signal?: AbortSignal): Promise<{
    mailboxes: Mailbox[];
    mailboxState: string;
    identities: Identity[];
  }> {
    const res = await this.call(
      [
        ['Mailbox/get', { accountId: this.accountId }, 'mb'],
        ['Identity/get', { accountId: this.accountId }, 'id'],
      ],
      [JMAP_CORE, JMAP_MAIL, JMAP_SUBMISSION],
      signal,
    );

    const mbResp = res.methodResponses.find((r) => r[2] === 'mb')?.[1] as
      | { list?: Mailbox[]; state?: string }
      | undefined;
    const idResp = res.methodResponses.find((r) => r[2] === 'id')?.[1] as { list?: Identity[] } | undefined;

    return {
      mailboxes: sortMailboxes(mbResp?.list ?? []),
      mailboxState: mbResp?.state ?? '',
      identities: idResp?.list ?? [],
    };
  }

  async fetchMailboxChanges(sinceState: string, signal?: AbortSignal): Promise<MailboxChangesResult> {
    if (!sinceState) return { cannotCalculateChanges: true };
    try {
      const res = await this.call(
        [
          ['Mailbox/changes', { accountId: this.accountId, sinceState }, 'mc'],
          [
            'Mailbox/get',
            {
              accountId: this.accountId,
              '#ids': { resultOf: 'mc', name: 'Mailbox/changes', path: '/created' },
            },
            'mcreate',
          ],
          [
            'Mailbox/get',
            {
              accountId: this.accountId,
              '#ids': { resultOf: 'mc', name: 'Mailbox/changes', path: '/updated' },
            },
            'mupdate',
          ],
        ],
        [JMAP_CORE, JMAP_MAIL],
        signal,
      );

      const mc = res.methodResponses.find((r) => r[2] === 'mc')?.[1] as
        | { newState?: string; hasMoreChanges?: boolean; destroyed?: string[] }
        | undefined;
      const created =
        (res.methodResponses.find((r) => r[2] === 'mcreate')?.[1] as { list?: Mailbox[] } | undefined)?.list ?? [];
      const updated =
        (res.methodResponses.find((r) => r[2] === 'mupdate')?.[1] as { list?: Mailbox[] } | undefined)?.list ?? [];

      return {
        cannotCalculateChanges: false,
        newState: mc?.newState ?? sinceState,
        hasMoreChanges: Boolean(mc?.hasMoreChanges),
        created,
        updated,
        destroyed: mc?.destroyed ?? [],
      };
    } catch (err) {
      if (err instanceof JmapError && err.type === 'cannotCalculateChanges') {
        return { cannotCalculateChanges: true };
      }
      throw err;
    }
  }

  async fetchEmailChanges(sinceState: string, signal?: AbortSignal): Promise<EmailChangesResult> {
    if (!sinceState) return { cannotCalculateChanges: true };
    try {
      const created = new Set<string>();
      const updated = new Set<string>();
      const destroyed = new Set<string>();
      let currentState = sinceState;
      let hasMoreChanges = false;

      for (let page = 0; page < MAX_EMAIL_CHANGES_PAGES; page++) {
        const res = await this.call(
          [['Email/changes', { accountId: this.accountId, sinceState: currentState, maxChanges: 100 }, 'ec']],
          [JMAP_CORE, JMAP_MAIL],
          signal,
        );
        const ec = res.methodResponses.find((r) => r[2] === 'ec')?.[1] as
          | {
              newState?: string;
              hasMoreChanges?: boolean;
              created?: string[];
              updated?: string[];
              destroyed?: string[];
            }
          | undefined;

        for (const id of ec?.created ?? []) {
          destroyed.delete(id);
          created.add(id);
        }
        for (const id of ec?.updated ?? []) {
          if (!destroyed.has(id)) updated.add(id);
        }
        for (const id of ec?.destroyed ?? []) {
          created.delete(id);
          updated.delete(id);
          destroyed.add(id);
        }

        const nextState = ec?.newState ?? currentState;
        hasMoreChanges = Boolean(ec?.hasMoreChanges);
        if (hasMoreChanges && nextState === currentState) {
          return { cannotCalculateChanges: true };
        }
        currentState = nextState;
        if (!hasMoreChanges) break;
      }

      return {
        cannotCalculateChanges: false,
        newState: currentState,
        hasMoreChanges,
        created: [...created],
        updated: [...updated],
        destroyed: [...destroyed],
      };
    } catch (err) {
      if (err instanceof JmapError && err.type === 'cannotCalculateChanges') {
        return { cannotCalculateChanges: true };
      }
      throw err;
    }
  }

  async fetchEmailQueryChanges(
    filter: Record<string, unknown>,
    sinceQueryState: string,
    signal?: AbortSignal,
  ): Promise<EmailQueryChangesResult> {
    if (!sinceQueryState) return { cannotCalculateChanges: true };
    try {
      const res = await this.call(
        [
          [
            'Email/queryChanges',
            {
              accountId: this.accountId,
              filter,
              sort: [{ property: 'receivedAt', isAscending: false }],
              collapseThreads: true,
              sinceQueryState,
              maxChanges: 100,
              calculateTotal: true,
            },
            'qc',
          ],
        ],
        [JMAP_CORE, JMAP_MAIL],
        signal,
      );
      const qc = res.methodResponses.find((r) => r[2] === 'qc')?.[1] as
        | {
            oldQueryState?: string;
            newQueryState?: string;
            total?: number;
            removed?: string[];
            added?: { id: string; index: number }[];
          }
        | undefined;
      if (!qc?.newQueryState) {
        return { cannotCalculateChanges: true };
      }
      return {
        cannotCalculateChanges: false,
        oldQueryState: qc.oldQueryState ?? sinceQueryState,
        newQueryState: qc.newQueryState,
        total: qc.total,
        removed: qc.removed ?? [],
        added: qc.added ?? [],
      };
    } catch (err) {
      if (
        err instanceof JmapError &&
        (err.type === 'cannotCalculateChanges' || err.type === 'tooManyChanges')
      ) {
        return { cannotCalculateChanges: true };
      }
      throw err;
    }
  }

  async fetchThreadEmailIds(threadId: string, signal?: AbortSignal): Promise<string[] | null> {
    const res = await this.call(
      [['Thread/get', { accountId: this.accountId, ids: [threadId] }, 't']],
      [JMAP_CORE, JMAP_MAIL],
      signal,
    );
    const list = (res.methodResponses.find((r) => r[2] === 't')?.[1] as { list?: { id: string; emailIds: string[] }[] } | undefined)?.list ?? [];
    const thread = list.find((t) => t.id === threadId);
    return thread ? thread.emailIds : null;
  }

  async updateEmails(update: Record<string, Record<string, unknown>>, destroy?: string[]): Promise<void> {
    const args: Record<string, unknown> = { accountId: this.accountId };
    if (Object.keys(update).length > 0) args.update = update;
    if (destroy && destroy.length > 0) args.destroy = destroy;
    const res = await this.call([['Email/set', args, 'set']]);
    const payload = res.methodResponses[0]?.[1] as
      | { notUpdated?: Record<string, unknown>; notDestroyed?: Record<string, unknown> }
      | undefined;
    if (payload?.notUpdated && Object.keys(payload.notUpdated).length > 0) {
      throw new JmapError('Some emails could not be updated', 'notUpdated', payload.notUpdated);
    }
    if (payload?.notDestroyed && Object.keys(payload.notDestroyed).length > 0) {
      throw new JmapError('Some emails could not be deleted', 'notDestroyed', payload.notDestroyed);
    }
  }

  async uploadBlob(file: File): Promise<{ blobId: string; type: string; size: number }> {
    const url = this.session.uploadUrl.replace('{accountId}', encodeURIComponent(this.accountId));
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
      },
      body: file,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new JmapError(`Upload failed (${res.status}): ${text.slice(0, 200)}`);
    }
    return (await res.json()) as { blobId: string; type: string; size: number };
  }

  buildDownloadUrl(blobId: string, name: string, type: string, forceDownload = false): string {
    const url = this.session.downloadUrl
      .replace('{accountId}', encodeURIComponent(this.accountId))
      .replace('{blobId}', encodeURIComponent(blobId))
      .replace('{name}', encodeURIComponent(name || 'attachment'))
      .replace('{type}', encodeURIComponent(type || 'application/octet-stream'));
    return forceDownload ? `${url}${url.includes('?') ? '&' : '?'}download=1` : url;
  }

  buildEventSourceUrl(): string {
    const base = this.session.eventSourceUrl.replace(/\{\?[^}]+\}/, '');
    return `${base}?types=Email,Mailbox,Thread&closeafter=no&ping=30`;
  }
}

export async function fetchBootstrap(basePath: string): Promise<BootstrapResponse> {
  const normalized = basePath.replace(/\/+$/, '');
  const res = await fetch(`${normalized}/api/bootstrap`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new JmapError(`Bootstrap failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return (await res.json()) as BootstrapResponse;
}

const ROLE_ORDER: Record<string, number> = {
  inbox: 0,
  sent: 1,
  drafts: 2,
  archive: 3,
  junk: 4,
  trash: 5,
};

export function sortMailboxes(mailboxes: Mailbox[]): Mailbox[] {
  return [...mailboxes].sort((a, b) => {
    const ra = a.role ? (ROLE_ORDER[a.role] ?? 50) : 100;
    const rb = b.role ? (ROLE_ORDER[b.role] ?? 50) : 100;
    if (ra !== rb) return ra - rb;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.name.localeCompare(b.name);
  });
}
