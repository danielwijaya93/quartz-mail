export const WORKFLOW_STATUSES = [
  'qz-running',
  'qz-needs-approval',
  'qz-done',
  'qz-error',
] as const;

export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export interface WorkflowStatusMeta {
  keyword: WorkflowStatus;
  label: string;
  shortLabel: string;
  dotClass: string;
  pillClass: string;
  activeButtonClass: string;
}

export const WORKFLOW_STATUS_META: Record<WorkflowStatus, WorkflowStatusMeta> = {
  'qz-running': {
    keyword: 'qz-running',
    label: 'Running',
    shortLabel: 'Running',
    dotClass: 'bg-amber-500 animate-pulse',
    pillClass:
      'bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/30',
    activeButtonClass:
      'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40',
  },
  'qz-needs-approval': {
    keyword: 'qz-needs-approval',
    label: 'Needs Approval',
    shortLabel: 'Approval',
    dotClass: 'bg-rose-500',
    pillClass:
      'bg-rose-500/12 text-rose-700 dark:text-rose-300 border border-rose-500/30',
    activeButtonClass:
      'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/40',
  },
  'qz-done': {
    keyword: 'qz-done',
    label: 'Done',
    shortLabel: 'Done',
    dotClass: 'bg-emerald-500',
    pillClass:
      'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30',
    activeButtonClass:
      'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40',
  },
  'qz-error': {
    keyword: 'qz-error',
    label: 'Error',
    shortLabel: 'Error',
    dotClass: 'bg-red-600 dark:bg-red-400',
    pillClass:
      'bg-red-500/12 text-red-700 dark:text-red-300 border border-red-500/30',
    activeButtonClass:
      'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/40',
  },
};

const STATUS_SET = new Set<string>(WORKFLOW_STATUSES);

// Priority order when multiple messages in a thread carry different qz-* keywords:
// active blockers and errors take precedence over a prior qz-done.
const STATUS_PRIORITY: readonly WorkflowStatus[] = [
  'qz-needs-approval',
  'qz-running',
  'qz-error',
  'qz-done',
];

export function isWorkflowStatus(value: string): value is WorkflowStatus {
  return STATUS_SET.has(value);
}

/**
 * Extracts the active workflow status across all visible messages in a thread.
 */
export function extractWorkflowStatus(
  members: ReadonlyArray<{ keywords: Record<string, boolean> }>,
): WorkflowStatus | null {
  for (const status of STATUS_PRIORITY) {
    if (members.some((m) => Boolean(m.keywords[status]))) {
      return status;
    }
  }
  return null;
}

/**
 * Builds a JMAP Email/set patch that enforces mutually exclusive qz-* status
 * keywords across all emails in a thread.
 */
export function buildWorkflowKeywordPatch(
  emailIds: readonly string[],
  targetEmailId: string,
  nextStatus: WorkflowStatus | null,
): Record<string, Record<string, unknown>> {
  const uniqueIds = new Set(emailIds);
  if (nextStatus && targetEmailId) {
    uniqueIds.add(targetEmailId);
  }
  const patch: Record<string, Record<string, unknown>> = {};
  for (const id of uniqueIds) {
    const update: Record<string, unknown> = {};
    for (const kw of WORKFLOW_STATUSES) {
      update[`keywords/${kw}`] = nextStatus === kw && id === targetEmailId ? true : null;
    }
    patch[id] = update;
  }
  return patch;
}

/**
 * Applies a mutually exclusive workflow status update to an in-memory keywords map.
 */
export function applyWorkflowStatusToKeywords(
  keywords: Record<string, boolean>,
  nextStatus: WorkflowStatus | null,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...keywords };
  for (const kw of WORKFLOW_STATUSES) {
    delete next[kw];
  }
  if (nextStatus) {
    next[nextStatus] = true;
  }
  return next;
}
