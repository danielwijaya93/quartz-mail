import { X } from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { JmapClient } from '../jmap/client.js';
import type { ComposePayload } from '../jmap/compose.js';
import { ComposerForm } from './ComposerForm.js';

interface ComposeModalProps {
  open: boolean;
  initialTo?: string;
  config: ClientConfig;
  client: JmapClient;
  onSend: (payload: ComposePayload) => Promise<void>;
  onClose: () => void;
}

export function ComposeModal({ open, initialTo, config, client, onSend, onClose }: ComposeModalProps) {
  if (!open) return null;

  return (
    <div
      aria-label="New Message"
      className="fixed bottom-4 right-4 z-40 w-[min(560px,calc(100vw-2rem))] shadow-2xl rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden"
    >
      <div className="flex items-center justify-between px-4 py-2.5 bg-[var(--surface-hover)] border-b border-[var(--border)]">
        <span className="text-sm font-semibold text-[var(--fg)]">New Message</span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close compose"
          className="p-1 rounded hover:bg-[var(--border)] text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="p-2">
        <ComposerForm
          config={config}
          client={client}
          initialTo={initialTo}
          onSend={onSend}
          onCancel={onClose}
        />
      </div>
    </div>
  );
}
