import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailFull } from '../../shared/jmap-types.js';
import { type ProgressStep, parseProgressDraftBody } from '../../shared/progress.js';
import { stripHtmlToText } from '../jmap/compose.js';
import { resolveDisplayContact } from '../utils/contacts.js';

interface ProgressDraftCardProps {
  email: EmailFull;
  config: ClientConfig;
  loadingBody: boolean;
  expanded?: boolean;
  onToggleExpanded?: () => void;
}

const MAX_COLLAPSED_STEPS = 5;
// Quartz collapses long runs into a synthetic first step; never render it
// as a fake step. (The timeline is append-only progress — there is no
// done/total fraction, because the total is discovered, not planned.)
const EARLIER_STEPS_RE = /^Completed (\d+) earlier step\(s\)$/;

const EXPIRY_TIME_FMT = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
});

function formatRemaining(ms: number): string {
  if (ms <= 0) return 'Expired';
  const totalSec = Math.ceil(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `in ${h}h ${m}m`;
  if (m > 0) return `in ${m}m ${String(s).padStart(2, '0')}s`;
  return `in ${s}s`;
}

function ApprovalExpiryBadge({ expiresAtMs }: { expiresAtMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const current = Date.now();
    setNow(current);
    if (current >= expiresAtMs) return;
    const timer = setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (next >= expiresAtMs) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [expiresAtMs]);

  const expiryTime = useMemo(() => EXPIRY_TIME_FMT.format(new Date(expiresAtMs)), [expiresAtMs]);

  return (
    <span className="mt-2 inline-flex text-[11px] font-semibold rounded-full border border-rose-500/30 bg-[var(--surface)] text-rose-600 px-2 py-0.5 tabular-nums">
      Expires {expiryTime} · {formatRemaining(expiresAtMs - now)}
    </span>
  );
}

// Deep-link the sudo page with an intent hint (?action=approve|deny). The
// sudo page auto-starts the biometric ceremony for approve (WebAuthn must
// run on that origin; the fingerprint itself confirms intent) and merely
// arms the Deny button for deny (no biometric proof — keep a confirming tap
// on the sudo page, where the exact command is visible).
function approvalActionUrl(rawUrl: string, action: 'approve' | 'deny'): string {
  try {
    const u = new URL(rawUrl.trim());
    u.searchParams.set('action', action);
    return u.toString();
  } catch {
    return rawUrl;
  }
}

// Collapsed view: last 2 done steps + the active/error step + pending steps
// in order, capped at MAX_COLLAPSED_STEPS, rendered in original order.
function collapsedVisibleIndexes(steps: ProgressStep[]): Set<number> {
  const selected = new Set<number>();
  let doneAdded = 0;
  for (let i = steps.length - 1; i >= 0 && doneAdded < 2; i--) {
    if (steps[i]!.state === 'done') {
      selected.add(i);
      doneAdded++;
    }
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]!.state === 'active' || steps[i]!.state === 'error') {
      selected.add(i);
      break;
    }
  }
  for (let i = 0; i < steps.length && selected.size < MAX_COLLAPSED_STEPS; i++) {
    if (steps[i]!.state === 'pending') selected.add(i);
  }
  for (let i = steps.length - 1; i >= 0 && selected.size < MAX_COLLAPSED_STEPS; i--) {
    selected.add(i);
  }
  return selected;
}

export function ProgressDraftCard({
  email,
  config,
  loadingBody,
  expanded = false,
  onToggleExpanded,
}: ProgressDraftCardProps) {
  const textPartId = email.textBody?.[0]?.partId ?? null;
  const htmlPartId = email.htmlBody?.[0]?.partId ?? null;
  const textVal = textPartId ? email.bodyValues?.[textPartId]?.value : undefined;
  const htmlVal = htmlPartId ? email.bodyValues?.[htmlPartId]?.value : undefined;
  const rawBody = useMemo(() => {
    if (textVal?.trim()) return textVal;
    if (htmlVal?.trim()) return stripHtmlToText(htmlVal);
    return email.preview || '';
  }, [textVal, htmlVal, email.preview]);
  const parsed = useMemo(() => parseProgressDraftBody(rawBody), [rawBody]);
  const senderContact = resolveDisplayContact(email.from?.[0], config);
  const agentLabel = parsed.agentName || senderContact.shorthand || 'Agent';

  const needsApproval = Boolean(email.keywords['qz-needs-approval'] || parsed.approval);
  const isError = Boolean(email.keywords['qz-error']);

  const steps = parsed.steps.filter(
    (step) => !(step.state === 'done' && EARLIER_STEPS_RE.test(step.text.trim())),
  );

  const accentBar = needsApproval ? 'bg-rose-600 dark:bg-rose-400' : isError ? 'bg-[var(--danger)]' : 'bg-[var(--accent)]';
  // Left edge only earns its place when attention is needed; while merely
  // working the pill already carries the state colour.
  const accentEdge = needsApproval
    ? 'bg-rose-600 dark:bg-rose-400'
    : isError
      ? 'bg-[var(--danger)]'
      : 'bg-transparent';
  const accentText = needsApproval
    ? 'text-rose-600 dark:text-rose-400'
    : isError
      ? 'text-[var(--danger)]'
      : 'text-[var(--accent)]';
  const avatarTone = needsApproval
    ? 'bg-rose-500/10 border-rose-500/25 text-rose-600'
    : isError
      ? 'bg-red-500/10 border-red-500/25 text-[var(--danger)]'
      : 'bg-[var(--accent)]/10 border-[var(--accent)]/25 text-[var(--accent)]';

  const showAll = expanded || steps.length <= MAX_COLLAPSED_STEPS;
  const visibleIndexes = showAll ? null : collapsedVisibleIndexes(steps);
  const visibleSteps = steps
    .map((step, idx) => ({ step, idx }))
    .filter(({ idx }) => visibleIndexes === null || visibleIndexes.has(idx));
  const hiddenCount = steps.length - visibleSteps.length;

  const expiresAtMs = parsed.approval?.expiresAt ? Date.parse(parsed.approval.expiresAt) : Number.NaN;
  const hasExpiry = Number.isFinite(expiresAtMs);

  return (
    <section
      aria-label="Live agent progress"
      className="relative overflow-hidden mx-4 sm:mx-5 my-3 rounded-[14px] border border-[var(--border)] bg-[var(--surface)]"
    >
      <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-[3px] ${accentEdge}`} />
      <div className="px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            aria-hidden="true"
            className={`w-7 h-7 rounded-lg border flex items-center justify-center text-[13px] font-bold shrink-0 ${avatarTone}`}
          >
            {agentLabel.charAt(0).toUpperCase() || '?'}
          </span>
          <span className="text-sm font-bold text-[var(--fg)] shrink-0">{agentLabel}</span>
          <span className="ml-auto flex items-center gap-2 shrink-0">
            <span
              aria-hidden="true"
              className={`w-1.5 h-1.5 rounded-full ${accentBar} ${isError ? '' : 'motion-safe:animate-pulse'}`}
            />
            <span className={`text-[10px] font-bold tracking-[0.12em] ${accentText}`}>
              {needsApproval ? 'NEEDS YOU' : isError ? 'ERROR' : 'LIVE'}
            </span>
          </span>
        </div>

        {loadingBody && parsed.steps.length === 0 && parsed.notes.length === 0 ? (
          <div className="flex items-center gap-2 text-xs text-[var(--fg-muted)] py-1">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Syncing live progress…</span>
          </div>
        ) : (
          <>
            {visibleSteps.length > 0 && (
              <ul className="mt-3">
                {visibleSteps.map(({ step, idx }, visibleIdx) => {
                  const isLastVisible = visibleIdx === visibleSteps.length - 1;
                  const text =
                    step.state === 'active' && !/[….]{1,3}$/.test(step.text.trim())
                      ? `${step.text.trim()}…`
                      : step.text;
                  return (
                    <li key={`${idx}-${step.text}`} className="relative flex items-start gap-2.5 pb-1.5 last:pb-0">
                      {!isLastVisible && (
                        <span
                          aria-hidden="true"
                          className="absolute left-[8px] top-[19px] bottom-[-2px] w-px bg-[var(--border)]"
                        />
                      )}
                      <span className="relative z-10 mt-[1px] shrink-0 flex">
                        {step.state === 'done' ? (
                          <span className="w-[17px] h-[17px] rounded-full bg-[var(--surface-hover)] border border-[var(--border)] text-[var(--fg-muted)] inline-flex items-center justify-center">
                            <Check className="w-2.5 h-2.5" />
                          </span>
                        ) : step.state === 'active' ? (
                          <span
                            className={`w-[17px] h-[17px] rounded-full bg-[var(--surface)] border-2 inline-flex items-center justify-center ${needsApproval ? 'border-rose-500' : 'border-[var(--accent)]'}`}
                          >
                            <span
                              className={`w-[5px] h-[5px] rounded-full ${needsApproval ? 'bg-rose-500' : 'bg-[var(--accent)]'}`}
                            />
                          </span>
                        ) : step.state === 'error' ? (
                          <AlertCircle className="w-[17px] h-[17px] text-[var(--danger)]" />
                        ) : (
                          <span className="w-[17px] h-[17px] rounded-full border-[1.5px] border-slate-300 dark:border-slate-600 bg-[var(--surface)] inline-block" />
                        )}
                      </span>
                      <span
                        className={`text-[13.5px] leading-snug break-words ${
                          step.state === 'active'
                            ? 'font-semibold text-[var(--fg)]'
                            : step.state === 'error'
                              ? 'font-medium text-[var(--danger)]'
                              : 'text-[var(--fg-subtle)]'
                        }`}
                      >
                        {text}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}

            {hiddenCount > 0 && onToggleExpanded && (
              <button
                type="button"
                onClick={onToggleExpanded}
                aria-expanded={expanded}
                className="mt-0.5 ml-[27px] text-xs text-[var(--fg-subtle)] hover:text-[var(--fg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <ChevronDown
                  className={`w-3.5 h-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`}
                />
                Show all {steps.length} steps
              </button>
            )}
            {expanded && steps.length > MAX_COLLAPSED_STEPS && onToggleExpanded && (
              <button
                type="button"
                onClick={onToggleExpanded}
                aria-expanded={expanded}
                className="mt-0.5 ml-[27px] text-xs text-[var(--fg-subtle)] hover:text-[var(--fg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <ChevronDown className="w-3.5 h-3.5 rotate-180 transition-transform" />
                Show less
              </button>
            )}

            {parsed.notes.length > 0 && (
              <div className="mt-1.5 text-xs text-[var(--fg-muted)] whitespace-pre-wrap break-words">
                {parsed.notes.join('\n')}
              </div>
            )}

            {parsed.approval && (
              <div className="mt-3 rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3.5 flex flex-col gap-3 sm:flex-row sm:items-center">
                <div className="flex items-start gap-3 min-w-0 flex-1">
                  <span className="w-7 h-7 rounded-lg bg-[var(--surface)] border border-rose-500/25 text-rose-600 flex items-center justify-center shrink-0">
                    <ShieldAlert className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-rose-600">
                      Approval needed to run sudo
                    </div>
                    {parsed.approval.binary && (
                      <div className="mt-1.5">
                        <code className="font-mono text-[11.5px] bg-[var(--surface)] border border-rose-500/25 rounded-md px-1.5 py-0.5 text-rose-600 break-all">
                          {parsed.approval.binary}
                        </code>
                      </div>
                    )}
                    {parsed.approval.reason && (
                      <p className="mt-1.5 text-xs leading-relaxed text-[var(--fg-muted)] break-words">
                        {parsed.approval.reason}
                      </p>
                    )}
                    {hasExpiry && <ApprovalExpiryBadge expiresAtMs={expiresAtMs} />}
                  </div>
                </div>
                <div className="flex gap-2 shrink-0 w-full sm:w-auto">
                  <a
                    href={approvalActionUrl(parsed.approval.url, 'deny')}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex-1 sm:flex-none inline-flex items-center justify-center px-3.5 py-2 rounded-lg border border-rose-500/40 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 text-xs font-semibold transition-colors"
                  >
                    <span>Deny</span>
                  </a>
                  <a
                    href={approvalActionUrl(parsed.approval.url, 'approve')}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold transition-colors"
                  >
                    <span>Approve</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>
            )}

          </>
        )}
      </div>
    </section>
  );
}
