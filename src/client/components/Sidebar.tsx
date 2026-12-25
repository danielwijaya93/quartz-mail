import {
  Archive,
  FileEdit,
  Folder,
  Inbox,
  Pencil,
  Send,
  ShieldAlert,
  Star,
  Trash2,
} from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { Mailbox } from '../../shared/jmap-types.js';
import type { NavTarget } from '../state/useMailApp.js';
import { getQuickAliases } from '../utils/contacts.js';

interface SidebarProps {
  mailboxes: Mailbox[];
  config: ClientConfig;
  nav: NavTarget | null;
  collapsed: boolean;
  onNavigate: (target: NavTarget) => void;
  onCompose: (initialTo?: string) => void;
}

function getMailboxIcon(role: string | null) {
  switch (role) {
    case 'inbox':
      return Inbox;
    case 'sent':
      return Send;
    case 'drafts':
      return FileEdit;
    case 'archive':
      return Archive;
    case 'junk':
      return ShieldAlert;
    case 'trash':
      return Trash2;
    default:
      return Folder;
  }
}

export function Sidebar({ mailboxes, config, nav, collapsed, onNavigate, onCompose }: SidebarProps) {
  const quickAliases = getQuickAliases(config);

  return (
    <aside
      className={`shrink-0 border-r border-[var(--border)] bg-[var(--bg)] flex flex-col transition-all duration-150 ${
        collapsed ? 'w-16 items-center px-2' : 'w-60 px-3'
      } py-3 select-none`}
    >
      <button
        type="button"
        onClick={() => onCompose()}
        title="Compose (c)"
        className={`flex items-center justify-center gap-2.5 rounded-2xl bg-[var(--accent-bg)] text-[var(--accent)] hover:brightness-95 dark:hover:brightness-110 font-medium shadow-xs transition cursor-pointer ${
          collapsed ? 'w-11 h-11 p-0' : 'px-5 py-3 w-fit mb-4'
        }`}
      >
        <Pencil className="w-4 h-4 shrink-0" />
        {!collapsed && <span className="text-sm">Compose</span>}
      </button>

      <nav className={`flex-1 overflow-y-auto space-y-0.5 ${collapsed ? 'mt-4 w-full' : ''}`} aria-label="Mailboxes">
        {mailboxes.map((mb) => {
          const Icon = getMailboxIcon(mb.role);
          const isActive = nav?.kind === 'mailbox' && nav.mailboxId === mb.id;
          const badge = mb.role === 'drafts' ? mb.totalEmails : mb.unreadThreads || mb.unreadEmails;

          return (
            <button
              key={mb.id}
              type="button"
              onClick={() => onNavigate({ kind: 'mailbox', mailboxId: mb.id })}
              title={mb.name}
              className={`w-full flex items-center gap-3 rounded-r-full transition-colors cursor-pointer ${
                collapsed ? 'justify-center px-0 py-2.5 rounded-full' : 'px-3.5 py-2 text-sm'
              } ${
                isActive
                  ? 'bg-[var(--surface-active)] text-[var(--accent)] font-semibold'
                  : 'text-[var(--fg)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              {!collapsed && (
                <>
                  <span className="truncate flex-1 text-left">{mb.name}</span>
                  {badge > 0 && (
                    <span className="text-xs font-semibold tabular-nums text-[var(--fg-muted)]">{badge}</span>
                  )}
                </>
              )}
            </button>
          );
        })}

        <button
          type="button"
          onClick={() => onNavigate({ kind: 'starred' })}
          title="Starred"
          className={`w-full flex items-center gap-3 rounded-r-full transition-colors cursor-pointer ${
            collapsed ? 'justify-center px-0 py-2.5 rounded-full' : 'px-3.5 py-2 text-sm'
          } ${
            nav?.kind === 'starred'
              ? 'bg-[var(--surface-active)] text-[var(--accent)] font-semibold'
              : 'text-[var(--fg)] hover:bg-[var(--surface-hover)]'
          }`}
        >
          <Star className="w-4 h-4 shrink-0" />
          {!collapsed && <span className="truncate flex-1 text-left">Starred</span>}
        </button>

        {quickAliases.length > 0 && (
          <div className={`pt-5 ${collapsed ? 'border-t border-[var(--border)] mt-3' : ''}`}>
            {!collapsed && (
              <div className="px-3.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-subtle)]">
                Quick Contacts
              </div>
            )}
            {quickAliases.map((alias) => {
              const isActive = nav?.kind === 'contact' && nav.email === alias.email;
              return (
                <button
                  key={alias.email}
                  type="button"
                  onClick={() => onNavigate({ kind: 'contact', email: alias.email, shorthand: alias.shorthand })}
                  title={`${alias.shorthand} (${alias.email})`}
                  className={`w-full flex items-center gap-2.5 rounded-r-full transition-colors cursor-pointer ${
                    collapsed ? 'justify-center px-0 py-2 rounded-full' : 'px-3.5 py-1.5 text-sm'
                  } ${
                    isActive
                      ? 'bg-[var(--surface-active)] text-[var(--accent)] font-semibold'
                      : 'text-[var(--fg)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  <span
                    className="w-5 h-5 rounded-full text-[11px] font-semibold text-white flex items-center justify-center shrink-0"
                    style={{ backgroundColor: alias.color || '#6366f1' }}
                  >
                    {(alias.label || alias.shorthand).slice(0, 1).toUpperCase()}
                  </span>
                  {!collapsed && (
                    <span className="truncate flex-1 text-left">{alias.shorthand}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </nav>

      {!collapsed && (
        <div className="pt-3 border-t border-[var(--border)] px-2 text-xs text-[var(--fg-muted)] truncate">
          {config.accountEmail}
        </div>
      )}
    </aside>
  );
}
