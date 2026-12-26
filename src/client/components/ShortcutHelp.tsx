import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

interface ShortcutHelpProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS = [
  { keys: '/', desc: 'Search messages' },
  { keys: 'c', desc: 'Compose new message' },
  { keys: 'j / k', desc: 'Move selection down / up' },
  { keys: 'Enter / o', desc: 'Open focused conversation' },
  { keys: 'Esc', desc: 'Back to list / clear search' },
  { keys: 'r', desc: 'Reply to open conversation' },
  { keys: 'e', desc: 'Archive conversation' },
  { keys: '#', desc: 'Move to Trash / Delete' },
  { keys: 's', desc: 'Star / unstar conversation' },
  { keys: 'x', desc: 'Select focused conversation' },
  { keys: 'Ctrl+Enter', desc: 'Send message from composer' },
  { keys: '?', desc: 'Toggle this shortcut sheet' },
];

export function ShortcutHelp({ open, onClose }: ShortcutHelpProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="shortcuts-title"
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
      className="m-auto w-[min(440px,90vw)] rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg)] p-0 shadow-2xl"
    >
      <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border)]">
        <h1 id="shortcuts-title" className="text-sm font-semibold">
          Keyboard Shortcuts
        </h1>
        <form method="dialog">
          <button
            type="submit"
            aria-label="Close"
            className="p-1 rounded hover:bg-[var(--surface-hover)] text-[var(--fg-muted)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </form>
      </div>
      <div className="p-4 divide-y divide-[var(--border)] text-sm">
        {SHORTCUTS.map((s) => (
          <div key={s.keys} className="py-2 flex items-center justify-between gap-4">
            <span className="text-[var(--fg-muted)]">{s.desc}</span>
            <kbd className="px-2 py-0.5 rounded bg-[var(--surface-hover)] border border-[var(--border)] text-xs font-mono">
              {s.keys}
            </kbd>
          </div>
        ))}
      </div>
    </dialog>
  );
}
