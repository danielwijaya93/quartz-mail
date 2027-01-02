import {
  JMAP_CORE,
  JMAP_MAIL,
  JMAP_SUBMISSION,
  type EmailAddress,
  type EmailFull,
  type Identity,
  type Mailbox,
} from '../../shared/jmap-types.js';
import { JmapError, type JmapClient } from './client.js';

const MAX_REFERENCES = 20;

export interface UploadedAttachment {
  blobId: string;
  name: string;
  type: string;
  size: number;
}

export interface ComposePayload {
  to: EmailAddress[];
  cc?: EmailAddress[];
  subject: string;
  markdownBody: string;
  attachments?: UploadedAttachment[];
  replyToEmail?: EmailFull;
  replaceDraftId?: string;
}

/**
 * RFC 8621 requires bare message-IDs without angle brackets (`abc@host`, not `<abc@host>`).
 * Stalwart double-wraps angle brackets if they are included, breaking threading.
 */
export function stripAngleBrackets(id: string): string {
  return id.trim().replace(/^<+/, '').replace(/>+$/, '').trim();
}

export function buildThreadingHeaders(replyToEmail?: EmailFull): {
  inReplyTo?: string[];
  references?: string[];
} {
  if (!replyToEmail) return {};
  const parentMsgId = replyToEmail.messageId?.[0] ? stripAngleBrackets(replyToEmail.messageId[0]) : '';
  if (!parentMsgId) return {};

  const existingRefs = (replyToEmail.references ?? []).map(stripAngleBrackets).filter(Boolean);
  const combined = [...existingRefs];
  if (!combined.includes(parentMsgId)) {
    combined.push(parentMsgId);
  }

  // Cap references at 20 entries: keep root message + most recent 19
  const capped =
    combined.length > MAX_REFERENCES
      ? [combined[0]!, ...combined.slice(-(MAX_REFERENCES - 1))]
      : combined;

  return {
    inReplyTo: [parentMsgId],
    references: capped,
  };
}

export function computeReplyRecipients(
  email: EmailFull,
  selfEmail: string,
  mode: 'reply' | 'reply-all',
): { to: EmailAddress[]; cc: EmailAddress[] } {
  const selfLower = selfEmail.toLowerCase();
  const primary = email.replyTo?.[0] ?? email.from?.[0];

  if (mode === 'reply') {
    if (primary && primary.email.toLowerCase() !== selfLower) {
      return { to: [primary], cc: [] };
    }
    // Replying to own sent message: reply to the original `to` recipients
    const fallbackTo = (email.to ?? []).filter((a) => a.email.toLowerCase() !== selfLower);
    return { to: fallbackTo.length > 0 ? fallbackTo : primary ? [primary] : [], cc: [] };
  }

  const seen = new Set<string>([selfLower]);
  const to: EmailAddress[] = [];
  const cc: EmailAddress[] = [];

  for (const addr of [primary, ...(email.to ?? [])]) {
    if (!addr?.email) continue;
    const key = addr.email.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      to.push(addr);
    }
  }

  for (const addr of email.cc ?? []) {
    if (!addr?.email) continue;
    const key = addr.email.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cc.push(addr);
    }
  }

  return { to, cc };
}

export interface DraftInitials {
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  body: string;
  attachments: UploadedAttachment[];
}

/**
 * Initial values for editing an existing server-side $draft in place.
 * Body preference mirrors the former modal path: plain text, else stripped
 * HTML, else the preview snippet. Only blob-backed attachments carry over.
 */
export function buildDraftInitials(email: EmailFull): DraftInitials {
  const textPartId = email.textBody?.[0]?.partId ?? null;
  const htmlPartId = email.htmlBody?.[0]?.partId ?? null;
  const textVal = textPartId ? email.bodyValues?.[textPartId]?.value : undefined;
  const htmlVal = htmlPartId ? email.bodyValues?.[htmlPartId]?.value : undefined;
  const body = textVal?.trim()
    ? textVal
    : htmlVal?.trim()
      ? stripHtmlToText(htmlVal)
      : email.preview || '';
  const attachments: UploadedAttachment[] = (email.attachments ?? [])
    .filter((att): att is typeof att & { blobId: string } => Boolean(att.blobId))
    .map((att) => ({
      blobId: att.blobId,
      name: att.name || 'attachment',
      type: att.type || 'application/octet-stream',
      size: att.size,
    }));
  return {
    to: email.to ?? [],
    cc: email.cc ?? [],
    subject: email.subject?.trim() || '',
    body,
    attachments,
  };
}

/**
 * Resolve the in-thread parent of a reply-origin draft so editing it keeps
 * its threading headers. Returns undefined for standalone drafts (no
 * inReplyTo). When the parent is not among the loaded emails, returns a
 * synthetic header-only fallback preserving draft.inReplyTo / draft.references.
 */
export function findThreadingParent(draft: EmailFull, emails: readonly EmailFull[]): EmailFull | undefined {
  const parentId = draft.inReplyTo?.[0] ? stripAngleBrackets(draft.inReplyTo[0]) : '';
  if (!parentId) return undefined;
  const found = emails.find(
    (e) => e.id !== draft.id && (e.messageId ?? []).some((mid) => stripAngleBrackets(mid) === parentId),
  );
  if (found) return found;
  const refs = (draft.references ?? []).map(stripAngleBrackets).filter(Boolean);
  // buildThreadingHeaders appends parentId if absent, so exclude it here to avoid duplicating or reordering.
  const priorRefs = refs.filter((r) => r !== parentId);
  return {
    id: '',
    threadId: draft.threadId,
    mailboxIds: {},
    keywords: {},
    receivedAt: draft.receivedAt,
    preview: '',
    hasAttachment: false,
    messageId: [parentId],
    ...(priorRefs.length > 0 ? { references: priorRefs } : {}),
  };
}

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatAddressForHeader(addr: EmailAddress): string {
  return addr.name ? `${addr.name} <${addr.email}>` : addr.email;
}

export function buildForwardContent(email: EmailFull): {
  subject: string;
  body: string;
  attachments: UploadedAttachment[];
} {
  const baseSubject = email.subject?.trim() || '';
  const subject = /^fwd:/i.test(baseSubject) ? baseSubject : `Fwd: ${baseSubject}`;

  const textPartId = email.textBody?.[0]?.partId ?? null;
  const htmlPartId = email.htmlBody?.[0]?.partId ?? null;
  const textVal = textPartId ? email.bodyValues?.[textPartId]?.value : undefined;
  const htmlVal = htmlPartId ? email.bodyValues?.[htmlPartId]?.value : undefined;

  const originalBody = textVal?.trim()
    ? textVal.trim()
    : htmlVal?.trim()
      ? stripHtmlToText(htmlVal)
      : (email.preview || '').trim();

  const fromLine = (email.from ?? []).map(formatAddressForHeader).join(', ') || '(unknown)';
  const toLine = (email.to ?? []).map(formatAddressForHeader).join(', ');
  const ccLine = (email.cc ?? []).map(formatAddressForHeader).join(', ');
  const dateObj = new Date(email.receivedAt);
  const dateLine = Number.isNaN(dateObj.getTime()) ? email.receivedAt : dateObj.toUTCString();

  const headerLines = [
    '---------- Forwarded message ----------',
    `From: ${fromLine}`,
    `Date: ${dateLine}`,
    `Subject: ${baseSubject || '(no subject)'}`,
    ...(toLine ? [`To: ${toLine}`] : []),
    ...(ccLine ? [`Cc: ${ccLine}`] : []),
  ];

  const body = `\n\n${headerLines.join('\n')}\n\n${originalBody}`;

  const attachments: UploadedAttachment[] = (email.attachments ?? [])
    .filter((att): att is typeof att & { blobId: string } => Boolean(att.blobId))
    .map((att) => ({
      blobId: att.blobId,
      name: att.name || 'attachment',
      type: att.type || 'application/octet-stream',
      size: att.size,
    }));

  return { subject, body, attachments };
}

function escapeBasicHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br/>');
}

export async function renderMarkdownToEmailHtml(markdown: string): Promise<string> {
  const { marked } = await import('marked');
  const html = marked.parse(markdown, { async: false, gfm: true, breaks: true }) as string;
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.6;">${html}</div>`;
}

export function buildDraftEmailObject(
  from: EmailAddress,
  draftsMailboxId: string,
  payload: ComposePayload,
  renderedHtml?: string,
): Record<string, unknown> {
  const textBody = payload.markdownBody;
  const htmlBody =
    renderedHtml ??
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.6;">${escapeBasicHtml(payload.markdownBody)}</div>`;
  const threading = buildThreadingHeaders(payload.replyToEmail);

  const emailCreate: Record<string, unknown> = {
    mailboxIds: { [draftsMailboxId]: true },
    keywords: { $draft: true, $seen: true },
    from: [from],
    to: payload.to,
    ...(payload.cc && payload.cc.length > 0 ? { cc: payload.cc } : {}),
    subject: payload.subject,
    ...threading,
    // RFC 8621 §4.6: use textBody/htmlBody (not bodyStructure) so attachments can be supplied alongside body parts
    textBody: [{ partId: 'text', type: 'text/plain' }],
    htmlBody: [{ partId: 'html', type: 'text/html' }],
    bodyValues: {
      text: { value: textBody },
      html: { value: htmlBody },
    },
  };

  if (payload.attachments && payload.attachments.length > 0) {
    emailCreate.attachments = payload.attachments.map((att) => ({
      blobId: att.blobId,
      name: att.name,
      type: att.type || 'application/octet-stream',
      disposition: 'attachment',
    }));
  }

  return emailCreate;
}

export function buildDraftOnlyCalls(
  accountId: string,
  from: EmailAddress,
  draftsMailboxId: string,
  payload: ComposePayload,
  renderedHtml?: string,
  replaceDraftId?: string,
): [string, Record<string, unknown>, string][] {
  return [
    [
      'Email/set',
      {
        accountId,
        create: { draft: buildDraftEmailObject(from, draftsMailboxId, payload, renderedHtml) },
        ...(replaceDraftId ? { destroy: [replaceDraftId] } : {}),
      },
      'e',
    ],
  ];
}

export function buildDraftAndSubmissionCalls(
  accountId: string,
  from: EmailAddress,
  identityId: string,
  draftsMailboxId: string,
  sentMailboxId: string,
  payload: ComposePayload,
  renderedHtml?: string,
): [string, Record<string, unknown>, string][] {
  const emailCreate = buildDraftEmailObject(from, draftsMailboxId, payload, renderedHtml);

  return [
    [
      'Email/set',
      {
        accountId,
        create: { draft: emailCreate },
      },
      'e',
    ],
    [
      'EmailSubmission/set',
      {
        accountId,
        create: {
          sub: {
            identityId,
            emailId: '#draft',
          },
        },
        onSuccessUpdateEmail: {
          '#sub': {
            mailboxIds: { [sentMailboxId]: true },
            'keywords/$draft': null,
            'keywords/$seen': true,
          },
        },
      },
      's',
    ],
  ];
}

export async function sendEmail(
  client: JmapClient,
  mailboxes: Mailbox[],
  identities: Identity[],
  accountEmail: string,
  payload: ComposePayload,
): Promise<string> {
  if (payload.to.length === 0) {
    throw new JmapError('At least one recipient is required');
  }

  const draftsId = mailboxes.find((m) => m.role === 'drafts')?.id;
  const sentId = mailboxes.find((m) => m.role === 'sent')?.id;
  if (!draftsId || !sentId) {
    throw new JmapError('Account is missing Drafts or Sent mailbox');
  }

  const identity =
    identities.find((id) => id.email.toLowerCase() === accountEmail.toLowerCase()) ?? identities[0];
  if (!identity) {
    throw new JmapError('No JMAP sending identity found for this account');
  }

  const htmlBody = await renderMarkdownToEmailHtml(payload.markdownBody);
  const calls = buildDraftAndSubmissionCalls(
    client.accountId,
    { name: identity.name || undefined, email: identity.email },
    identity.id,
    draftsId,
    sentId,
    payload,
    htmlBody,
  );

  const res = await client.call(calls, [JMAP_CORE, JMAP_MAIL, JMAP_SUBMISSION], undefined, undefined, false);

  const emailTuple = res.methodResponses.find((r) => r[2] === 'e');
  const subTuple = res.methodResponses.find((r) => r[2] === 's');

  if (emailTuple?.[0] === 'error') {
    const errPayload = emailTuple[1];
    throw new JmapError(
      `JMAP error: ${String(errPayload.type ?? 'unknown')} ${String(errPayload.description ?? '')}`.trim(),
      String(errPayload.type ?? 'unknown'),
      errPayload,
    );
  }

  const emailRes = emailTuple?.[1] as
    | { created?: { draft?: { id: string } }; notCreated?: Record<string, { type?: string; description?: string }> }
    | undefined;
  const subRes = subTuple?.[1] as
    | { created?: { sub?: { id: string } }; notCreated?: Record<string, { type?: string; description?: string }> }
    | undefined;

  if (emailRes?.notCreated?.draft) {
    const err = emailRes.notCreated.draft;
    const detail = [err.type, err.description].filter(Boolean).join(': ');
    throw new JmapError(
      detail ? `Failed to create email draft (${detail})` : 'Failed to create email draft',
      err.type ?? 'notCreated',
      err,
    );
  }

  if (subTuple?.[0] === 'error') {
    const createdDraftId = emailRes?.created?.draft?.id;
    if (createdDraftId) {
      await client.updateEmails({}, [createdDraftId]).catch(() => {});
    }
    const errPayload = subTuple[1];
    throw new JmapError(
      `JMAP error: ${String(errPayload.type ?? 'unknown')} ${String(errPayload.description ?? '')}`.trim(),
      String(errPayload.type ?? 'unknown'),
      errPayload,
    );
  }

  if (subRes?.notCreated?.sub) {
    // Clean up failed draft so it does not silently strand
    const createdDraftId = emailRes?.created?.draft?.id;
    if (createdDraftId) {
      await client.updateEmails({}, [createdDraftId]).catch(() => {});
    }
    const err = subRes.notCreated.sub;
    const detail = [err.type, err.description].filter(Boolean).join(': ');
    throw new JmapError(
      detail ? `Email submission rejected by server (${detail})` : 'Email submission rejected by server',
      err.type ?? 'notSubmitted',
      err,
    );
  }

  if (payload.replaceDraftId) {
    await client.updateEmails({}, [payload.replaceDraftId]).catch(() => {});
  }

  return emailRes?.created?.draft?.id ?? '';
}

/**
 * Persist a real server-side draft (Drafts mailbox, `$draft` keyword) without
 * submitting it. Used when a composer is closed/minimized so the draft shows
 * up in Drafts on every device, not just in this browser's localStorage.
 * Updates `payload.replaceDraftId` in place when one is already known.
 * Unlike sending, a draft may have no recipients yet.
 */
export async function saveDraft(
  client: JmapClient,
  mailboxes: Mailbox[],
  identities: Identity[],
  accountEmail: string,
  payload: ComposePayload,
): Promise<string> {
  const draftsId = mailboxes.find((m) => m.role === 'drafts')?.id;
  if (!draftsId) {
    throw new JmapError('Account is missing Drafts mailbox');
  }

  const identity =
    identities.find((id) => id.email.toLowerCase() === accountEmail.toLowerCase()) ?? identities[0];
  if (!identity) {
    throw new JmapError('No JMAP sending identity found for this account');
  }

  const from: EmailAddress = { name: identity.name || undefined, email: identity.email };
  const htmlBody = await renderMarkdownToEmailHtml(payload.markdownBody);

  // RFC 8621 §4.6: Email objects are immutable except mailboxIds/keywords, so
  // editing an existing server draft must create a replacement and destroy the
  // prior draft ID in one Email/set call rather than calling `update`.
  const res = await client.call(
    buildDraftOnlyCalls(client.accountId, from, draftsId, payload, htmlBody, payload.replaceDraftId),
    [JMAP_CORE, JMAP_MAIL],
    undefined,
    undefined,
    false,
  );
  const emailTuple = res.methodResponses.find((r) => r[2] === 'e');
  if (emailTuple?.[0] === 'error') {
    const errPayload = emailTuple[1];
    throw new JmapError(
      `JMAP error: ${String(errPayload.type ?? 'unknown')} ${String(errPayload.description ?? '')}`.trim(),
      String(errPayload.type ?? 'unknown'),
      errPayload,
    );
  }
  const emailRes = emailTuple?.[1] as
    | { created?: { draft?: { id: string } }; notCreated?: Record<string, { type?: string; description?: string }> }
    | undefined;
  if (emailRes?.notCreated?.draft) {
    const err = emailRes.notCreated.draft;
    const detail = [err.type, err.description].filter(Boolean).join(': ');
    throw new JmapError(
      detail ? `Failed to save email draft (${detail})` : 'Failed to save email draft',
      err.type ?? 'notCreated',
      err,
    );
  }
  return emailRes?.created?.draft?.id ?? '';
}
