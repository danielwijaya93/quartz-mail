import type { BootstrapResponse, JmapSession } from '../../shared/config-types.js';
import {
  JMAP_CORE,
  JMAP_MAIL,
  JMAP_SUBMISSION,
  type Identity,
  type JmapResponse,
  type Mailbox,
} from '../../shared/jmap-types.js';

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
    this.maxObjectsInGet = Math.min(coreCap?.maxObjectsInGet ?? 200, 200);
  }

  /**
   * Executes a JMAP method call batch. Never auto-retries to guarantee mutating `/set` idempotency.
   */
  async call(
    methodCalls: [string, Record<string, unknown>, string][],
    using: string[] = [JMAP_CORE, JMAP_MAIL],
  ): Promise<JmapResponse> {
    const res = await fetch(this.session.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ using, methodCalls }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new JmapError(`JMAP HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    const data = (await res.json()) as JmapResponse;
    for (const [name, payload] of data.methodResponses) {
      if (name === 'error') {
        throw new JmapError(
          `JMAP error: ${String(payload.type ?? 'unknown')} ${String(payload.description ?? '')}`.trim(),
          String(payload.type ?? 'unknown'),
          payload,
        );
      }
    }
    return data;
  }

  async fetchMailboxesAndIdentities(): Promise<{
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
