import { useState } from 'react';
import { Maximize2, Minimize2, X } from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailAddress } from '../../shared/jmap-types.js';
import type { JmapClient } from '../jmap/client.js';
import type { ComposePayload, UploadedAttachment } from '../jmap/compose.js';
import { ComposerForm } from './ComposerForm.js';
import { newComposeDraftKey } from '../utils/drafts.js';

interface ComposeModalProps {
  open: boolean;
  initialTo?: EmailAddress[] | string;
  initialCc?: EmailAddress[] | string;
  initialSubject?: string;
  initialBody?: string;
  initialAttachments?: UploadedAttachment[];
  replaceDraftId?: string;
  draftKey?: string;
  skipRestoreDraft?: boolean;
  config: ClientConfig;
  client: JmapClient;
  knownContacts: EmailAddress[];
  onSend: (payload: ComposePayload) => Promise<void>;
  onClose: () => void;
  onSaveDraft?: (payload: ComposePayload) => Promise<string>;
  onDiscardDraft?: (draftId: string) => Promise<void>;
}

export function ComposeModal({
  open,
  initialTo,
  initialCc,
  initialSubject,
  initialBody,
  initialAttachments,
  replaceDraftId,
  draftKey,
  skipRestoreDraft = false,
  config,
  client,
  knownContacts,
  onSend,
  onClose,
  onSaveDraft,
  onDiscardDraft,
}: ComposeModalProps) {
  const [fallbackDraftKey] = useState(newComposeDraftKey);
  const effectiveDraftKey = draftKey ?? fallbackDraftKey;
  const [expanded, setExpanded] = useState(false);
  const [closeSignal, setCloseSignal] = useState(0);

  if (!open) return null;

  const panel = (
    <div
      aria-label={replaceDraftId ? 'Edit Draft' : 'New Message'}
      className={`flex flex-col shadow-2xl border-[var(--border)] bg-[var(--surface)] overflow-hidden transition-all ${
        expanded
          ? 'fixed inset-0 sm:static sm:w-[min(1040px,92vw)] sm:h-[min(780px,86vh)] sm:rounded-xl sm:border'
          : 'fixed inset-0 sm:inset-auto sm:bottom-4 sm:right-4 z-40 sm:w-[min(560px,calc(100vw-2rem))] sm:h-[520px] sm:rounded-xl sm:border'
      }`}
    >
      <div className="flex items-center justify-between px-4 py-2.5 bg-[var(--surface-hover)] border-b border-[var(--border)] shrink-0">
        <span className="text-sm font-semibold text-[var(--fg)]">
          {replaceDraftId ? 'Edit Draft' : 'New Message'}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? 'Exit full size' : 'Full size'}
            aria-label={expanded ? 'Exit full size' : 'Full size'}
            className="hidden sm:inline-flex p-1 rounded hover:bg-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
          >
            {expanded ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => setCloseSignal((n) => n + 1)}
            aria-label="Close compose"
            title="Minimize / close (draft saved to Drafts)"
            className="p-1 rounded hover:bg-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <ComposerForm
        key={replaceDraftId || effectiveDraftKey}
        config={config}
        client={client}
        knownContacts={knownContacts}
        initialTo={initialTo}
        initialCc={initialCc}
        initialSubject={initialSubject}
        initialBody={initialBody}
        initialAttachments={initialAttachments}
        replaceDraftId={replaceDraftId}
        draftKey={effectiveDraftKey}
        skipRestoreDraft={skipRestoreDraft}
        borderless
        fillHeight
        onSend={onSend}
        onCancel={onClose}
        onSaveDraft={onSaveDraft}
        onDiscardDraft={onDiscardDraft}
        closeSignal={closeSignal}
      />
    </div>
  );

  return (
    <div
      onClick={(e) => {
        if (expanded && e.target === e.currentTarget) setExpanded(false);
      }}
      className={
        expanded
          ? 'fixed inset-0 z-40 bg-slate-950/45 backdrop-blur-[1px] flex items-center justify-center sm:p-4'
          : 'contents'
      }
    >
      {panel}
    </div>
  );
}
