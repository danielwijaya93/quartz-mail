import {
  AlertCircle,
  Check,
  ExternalLink,
  Loader2,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailFull } from '../../shared/jmap-types.js';
import { parseProgressDraftBody } from '../../shared/progress.js';
import { stripHtmlToText } from '../jmap/compose.js';
import { resolveDisplayContact } from '../utils/contacts.js';
import { formatListTime } from '../utils/format.js';

interface ProgressDraftCardProps {
  email: EmailFull;
  config: ClientConfig;
  loadingBody: boolean;
  onDiscard?: (draftId: string) => Promise<void>;
}

function extractPlainText(email: EmailFull): string {
  const textPartId = email.textBody?.[0]?.partId ?? null;
  const htmlPartId = email.htmlBody?.[0]?.partId ?? null;
  const textVal = textPartId ? email.bodyValues?.[textPartId]?.value : undefined;
  if (textVal?.trim()) return textVal;
  const htmlVal = htmlPartId ? email.bodyValues?.[htmlPartId]?.value : undefined;
  if (htmlVal?.trim()) return stripHtmlToText(htmlVal);
  return email.preview || '';
}

export function ProgressDraftCard({
  email,
  config,
  loadingBody,
  onDiscard,
}: ProgressDraftCardProps) {
  const rawBody = extractPlainText(email);
  const parsed = parseProgressDraftBody(rawBody);
  const senderContact = resolveDisplayContact(email.from?.[0], config);
  const agentLabel = parsed.agentName || senderContact.shorthand || 'Agent';

  const needsApproval = Boolean(email.keywords['qz-needs-approval'] || parsed.approval);
  const isError = Boolean(email.keywords['qz-error']);

  const cardTone = needsApproval
    ? 'bg-rose-500/7 border-rose-500/35'
    : isError
      ? 'bg-red-500/7 border-red-500/35'
      : 'bg-amber-500/7 border-amber-500/35';

  const headerDot = needsApproval
    ? 'bg-rose-500 animate-pulse'
    : isError
      ? 'bg-red-500'
      : 'bg-amber-500 animate-pulse';

  const headerTitle = parsed.statusLine
    ? `${agentLabel} — ${parsed.statusLine}`
    : needsApproval
      ? `${agentLabel} is waiting for biometric approval`
      : isError
        ? `${agentLabel} encountered an error`
        : `${agentLabel} is working…`;

  return (
    <section
      aria-label="Live agent progress"
      className={`mx-4 sm:mx-5 my-3 rounded-xl border p-4 transition-colors ${cardTone}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2 h-2 rounded-full shrink-0 ${headerDot}`} />
          <span className="text-sm font-semibold text-[var(--fg)] truncate">{headerTitle}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span
            title="Live JMAP draft replaced automatically as the agent works, then deleted when the final immutable email is sent."
            className="px-2 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[11px] font-mono text-[var(--fg-muted)]"
          >
            $draft · qz-progress
          </span>
          <span className="text-xs text-[var(--fg-muted)] tabular-nums">
            {formatListTime(email.receivedAt)}
          </span>
          {onDiscard && (
            <button
              type="button"
              onClick={() => {
                onDiscard(email.id).catch(() => {});
              }}
              title="Discard stale progress draft"
              aria-label="Discard progress draft"
              className="p-1 rounded-md text-[var(--fg-muted)] hover:text-[var(--danger)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {loadingBody && parsed.steps.length === 0 && parsed.notes.length === 0 ? (
        <div className="flex items-center gap-2 text-xs text-[var(--fg-muted)] py-1">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          <span>Syncing live progress…</span>
        </div>
      ) : (
        <>
          {parsed.steps.length > 0 && (
            <ul className="space-y-1.5 mb-2">
              {parsed.steps.map((step, idx) => (
                <li
                  key={`${idx}-${step.text}`}
                  className={`flex items-start gap-2 text-sm ${
                    step.state === 'pending'
                      ? 'text-[var(--fg-muted)]'
                      : step.state === 'error'
                        ? 'text-red-700 dark:text-red-300'
                        : 'text-[var(--fg)]'
                  }`}
                >
                  <span className="mt-0.5 shrink-0">
                    {step.state === 'done' ? (
                      <span className="w-4 h-4 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 inline-flex items-center justify-center">
                        <Check className="w-3 h-3" />
                      </span>
                    ) : step.state === 'active' ? (
                      <Loader2 className="w-4 h-4 text-amber-600 dark:text-amber-400 animate-spin" />
                    ) : step.state === 'error' ? (
                      <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400" />
                    ) : (
                      <span className="w-4 h-4 rounded-full border border-[var(--border)] inline-block" />
                    )}
                  </span>
                  <span className="leading-snug break-words">{step.text}</span>
                </li>
              ))}
            </ul>
          )}

          {parsed.notes.length > 0 && (
            <div className="text-xs text-[var(--fg-muted)] space-y-1 whitespace-pre-wrap break-words">
              {parsed.notes.join('\n')}
            </div>
          )}

          {parsed.approval && (
            <div className="mt-3 pt-3 border-t border-rose-500/25 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2 min-w-0">
                <ShieldAlert className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <div className="text-xs space-y-0.5 min-w-0">
                  <div className="font-semibold text-rose-700 dark:text-rose-300">
                    Biometric approval required (quartz sudo)
                  </div>
                  {parsed.approval.binary && (
                    <div className="text-[var(--fg-muted)] font-mono truncate">
                      {parsed.approval.binary}
                    </div>
                  )}
                  {parsed.approval.reason && (
                    <div className="text-[var(--fg-muted)] break-words">
                      {parsed.approval.reason}
                    </div>
                  )}
                </div>
              </div>
              <a
                href={parsed.approval.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shrink-0 transition-colors"
              >
                <span>Approve / Deny</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          )}
        </>
      )}
    </section>
  );
}
