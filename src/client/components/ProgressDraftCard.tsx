import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronDown,
  Loader2,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailFull } from '../../shared/jmap-types.js';
import { type ProgressStep, parseProgressDraftBody } from '../../shared/progress.js';
import { stripHtmlToText } from '../jmap/compose.js';
import { resolveDisplayContact } from '../utils/contacts.js';

interface ProgressDraftCardProps {
  email: EmailFull;
  config: ClientConfig;
  loadingBody: boolean;
  onDiscard?: (draftId: string) => Promise<void>;
  expanded?: boolean;
  onToggleExpanded?: () => void;
}

const MAX_COLLAPSED_STEPS = 5;
// Quartz collapses long runs into a synthetic first step; fold it into the
// counts instead of rendering it as a fake step.
const EARLIER_STEPS_RE = /^Completed (\d+) earlier step\(s\)$/;

function extractPlainText(email: EmailFull): string {
  const textPartId = email.textBody?.[0]?.partId ?? null;
  const htmlPartId = email.htmlBody?.[0]?.partId ?? null;
  const textVal = textPartId ? email.bodyValues?.[textPartId]?.value : undefined;
  if (textVal?.trim()) return textVal;
  const htmlVal = htmlPartId ? email.bodyValues?.[htmlPartId]?.value : undefined;
  if (htmlVal?.trim()) return stripHtmlToText(htmlVal);
  return email.preview || '';
}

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
  onDiscard,
  expanded = false,
  onToggleExpanded,
}: ProgressDraftCardProps) {
  const rawBody = extractPlainText(email);
  const parsed = parseProgressDraftBody(rawBody);
  const senderContact = resolveDisplayContact(email.from?.[0], config);
  const agentLabel = parsed.agentName || senderContact.shorthand || 'Agent';

  const needsApproval = Boolean(email.keywords['qz-needs-approval'] || parsed.approval);
  const isError = Boolean(email.keywords['qz-error']);

  let earlierCompleted = 0;
  const steps = parsed.steps.filter((step) => {
    const match = step.state === 'done' ? EARLIER_STEPS_RE.exec(step.text.trim()) : null;
    if (match) {
      earlierCompleted += Number.parseInt(match[1]!, 10) || 0;
      return false;
    }
    return true;
  });
  const doneCount = earlierCompleted + steps.filter((s) => s.state === 'done').length;
  const totalCount = earlierCompleted + steps.length;

  const activeStep = [...steps].reverse().find((s) => s.state === 'active' || s.state === 'error');
  const headerStatus = needsApproval
    ? 'Paused · waiting for you'
    : isError
      ? 'Stopped · error'
      : activeStep
        ? activeStep.text
        : parsed.statusLine || 'Working…';

  const accentBar = needsApproval ? 'bg-rose-600 dark:bg-rose-400' : isError ? 'bg-[var(--danger)]' : 'bg-[var(--accent)]';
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
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasExpiry) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasExpiry]);

  const progressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  return (
    <section
      aria-label="Live agent progress"
      className="relative overflow-hidden mx-4 sm:mx-5 my-3 rounded-[14px] border border-[var(--border)] bg-[var(--surface)]"
    >
      <span aria-hidden="true" className={`absolute inset-y-0 left-0 w-[3px] ${accentBar}`} />
      <div className="px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            aria-hidden="true"
            className={`w-7 h-7 rounded-lg border flex items-center justify-center text-[13px] font-bold shrink-0 ${avatarTone}`}
          >
            {agentLabel.charAt(0).toUpperCase() || '?'}
          </span>
          <span className="text-sm font-bold text-[var(--fg)] shrink-0">{agentLabel}</span>
          <span className="text-[13px] text-[var(--fg-muted)] truncate">{headerStatus}</span>
          <span className="ml-auto flex items-center gap-2 shrink-0">
            <span
              aria-hidden="true"
              className={`w-1.5 h-1.5 rounded-full ${accentBar} ${isError ? '' : 'motion-safe:animate-pulse'}`}
            />
            <span className={`text-[10px] font-bold tracking-[0.12em] ${accentText}`}>
              {needsApproval ? 'NEEDS YOU' : isError ? 'ERROR' : 'LIVE'}
            </span>
            {totalCount > 0 && (
              <span className="text-xs text-[var(--fg-muted)] tabular-nums">
                {doneCount}/{totalCount}
              </span>
            )}
          </span>
        </div>

        {totalCount > 0 && (
          <div
            role="progressbar"
            aria-valuenow={doneCount}
            aria-valuemin={0}
            aria-valuemax={totalCount}
            aria-label={`${doneCount} of ${totalCount} steps complete`}
            className="h-[3px] rounded-full bg-[var(--border)] mt-3 mb-2 overflow-hidden"
          >
            <div
              className={`h-full rounded-full transition-[width] duration-500 ${accentBar}`}
              style={{ width: `${progressPct}%` }}
            />
          </div>
        )}

        {loadingBody && parsed.steps.length === 0 && parsed.notes.length === 0 ? (
          <div className="flex items-center gap-2 text-xs text-[var(--fg-muted)] py-1">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Syncing live progress…</span>
          </div>
        ) : (
          <>
            {visibleSteps.length > 0 && (
              <ul className="mt-1.5">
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
                    {hasExpiry && (
                      <span className="mt-2 inline-flex text-[11px] font-semibold rounded-full border border-rose-500/30 bg-[var(--surface)] text-rose-600 px-2 py-0.5 tabular-nums">
                        Expires{' '}
                        {new Date(expiresAtMs).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}{' '}
                        · {formatRemaining(expiresAtMs - now)}
                      </span>
                    )}
                  </div>
                </div>
                <a
                  href={parsed.approval.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shrink-0 transition-colors w-full sm:w-auto"
                >
                  <span>Review &amp; approve</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </a>
              </div>
            )}

            <div className="mt-3 pt-2.5 border-t border-[var(--border)] flex items-center justify-between gap-3 text-[11.5px] text-[var(--fg-subtle)]">
              <span>This card disappears when the final reply arrives</span>
              {onDiscard && (
                <button
                  type="button"
                  onClick={() => {
                    onDiscard(email.id).catch(() => {});
                  }}
                  title="Discard stale progress draft"
                  className="inline-flex items-center gap-1 hover:text-[var(--danger)] cursor-pointer shrink-0"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Discard</span>
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
