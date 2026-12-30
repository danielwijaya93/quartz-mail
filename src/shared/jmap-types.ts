import type { WorkflowStatus } from './workflow.js';

export const JMAP_CORE = 'urn:ietf:params:jmap:core';
export const JMAP_MAIL = 'urn:ietf:params:jmap:mail';
export const JMAP_SUBMISSION = 'urn:ietf:params:jmap:submission';

export interface EmailAddress {
  name?: string | null;
  email: string;
}

export interface Mailbox {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number;
  totalEmails: number;
  unreadEmails: number;
  totalThreads: number;
  unreadThreads: number;
  isSubscribed?: boolean;
}

export interface EmailBodyPart {
  partId?: string | null;
  blobId?: string | null;
  size: number;
  name?: string | null;
  type: string;
  charset?: string | null;
  disposition?: string | null;
  cid?: string | null;
}

export interface EmailBodyValue {
  value: string;
  isEncodingProblem: boolean;
  isTruncated: boolean;
}

export interface EmailMetadata {
  id: string;
  blobId?: string;
  threadId: string;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  size?: number;
  receivedAt: string;
  sentAt?: string | null;
  messageId?: string[] | null;
  inReplyTo?: string[] | null;
  references?: string[] | null;
  from?: EmailAddress[] | null;
  to?: EmailAddress[] | null;
  cc?: EmailAddress[] | null;
  bcc?: EmailAddress[] | null;
  replyTo?: EmailAddress[] | null;
  subject?: string | null;
  preview: string;
  hasAttachment: boolean;
}

export interface EmailFull extends EmailMetadata {
  textBody?: EmailBodyPart[];
  htmlBody?: EmailBodyPart[];
  attachments?: EmailBodyPart[];
  bodyValues?: Record<string, EmailBodyValue>;
}

export interface Thread {
  id: string;
  emailIds: string[];
}

export interface Identity {
  id: string;
  name: string;
  email: string;
  replyTo?: EmailAddress[] | null;
  mayDelete?: boolean;
}

export interface ThreadSummary {
  threadId: string;
  representativeEmailId: string;
  emailIds: string[];
  visibleEmailCount: number;
  subject: string;
  preview: string;
  receivedAt: string;
  participants: EmailAddress[];
  latestFrom?: EmailAddress[] | null;
  latestTo?: EmailAddress[] | null;
  isUnread: boolean;
  isStarred: boolean;
  hasAttachment: boolean;
  hasProgressDraft: boolean;
  mailboxIds: Record<string, boolean>;
  workflowStatus: WorkflowStatus | null;
}

export interface JmapInvocation {
  0: string;
  1: Record<string, unknown>;
  2: string;
}

export interface JmapRequest {
  using: string[];
  methodCalls: [string, Record<string, unknown>, string][];
}

export interface JmapResponse {
  methodResponses: [string, Record<string, unknown>, string][];
  sessionState: string;
}

export interface StateChangeEvent {
  '@type': 'StateChange';
  changed: Record<string, Record<string, string>>;
}
