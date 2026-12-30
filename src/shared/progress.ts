export const PROGRESS_DRAFT_KEYWORD = 'qz-progress';

export type ProgressStepState = 'done' | 'active' | 'pending' | 'error';

export interface ProgressStep {
  state: ProgressStepState;
  text: string;
}

export interface ProgressApproval {
  url: string;
  binary?: string;
  reason?: string;
  expiresAt?: string;
}

export interface ParsedProgressDraft {
  agentName?: string;
  statusLine?: string;
  steps: ProgressStep[];
  approval?: ProgressApproval;
  notes: string[];
}

export function isProgressDraft(email: { keywords: Record<string, boolean> }): boolean {
  return Boolean(email.keywords['$draft'] && email.keywords[PROGRESS_DRAFT_KEYWORD]);
}

function isSafeApprovalUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.protocol === 'https:') return true;
    if (
      u.protocol === 'http:' &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Parses a human-readable (Thunderbird-friendly) plain-text progress draft body
 * into structured steps and an optional sudo biometric approval block.
 */
export function parseProgressDraftBody(rawText: string): ParsedProgressDraft {
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  let agentName: string | undefined;
  let statusLine: string | undefined;
  const steps: ProgressStep[] = [];
  const notes: string[] = [];

  let approvalUrl: string | undefined;
  let approvalBinary: string | undefined;
  let approvalReason: string | undefined;
  let approvalExpires: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Metadata key-value lines
    const kvMatch = line.match(/^(Status|Agent|Approval|Binary|Reason|Expires)\s*:\s*(.+)$/i);
    if (kvMatch) {
      const key = kvMatch[1]!.toLowerCase();
      const val = kvMatch[2]!.trim();
      if (key === 'agent' && !agentName) {
        agentName = val;
        continue;
      }
      if (key === 'status' && !statusLine) {
        statusLine = val;
        continue;
      }
      if (key === 'approval' && isSafeApprovalUrl(val)) {
        approvalUrl = val;
        continue;
      }
      if (key === 'binary') {
        approvalBinary = val;
        continue;
      }
      if (key === 'reason') {
        approvalReason = val;
        continue;
      }
      if (key === 'expires') {
        approvalExpires = val;
        continue;
      }
    }

    // Checklist step lines: - [x], - [>], - [~], - [!], - [ ]
    const stepMatch = line.match(/^[-*]\s*\[([xX>~! ])\]\s+(.+)$/);
    if (stepMatch) {
      const marker = stepMatch[1]!;
      const text = stepMatch[2]!.trim();
      let state: ProgressStepState = 'pending';
      if (marker === 'x' || marker === 'X') state = 'done';
      else if (marker === '>' || marker === '~') state = 'active';
      else if (marker === '!') state = 'error';
      steps.push({ state, text });
      continue;
    }

    notes.push(line);
  }

  const approval: ProgressApproval | undefined = approvalUrl
    ? {
        url: approvalUrl,
        binary: approvalBinary,
        reason: approvalReason,
        expiresAt: approvalExpires,
      }
    : undefined;

  return {
    agentName,
    statusLine,
    steps,
    approval,
    notes,
  };
}
