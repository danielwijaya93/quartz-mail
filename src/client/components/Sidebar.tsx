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
  X,
} from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { Mailbox } from '../../shared/jmap-types.js';
import {
  WORKFLOW_STATUSES,
  WORKFLOW_STATUS_META,
  type WorkflowStatus,
} from '../../shared/workflow.js';
import type { NavTarget } from '../state/useMailApp.js';
import { getQuickAliases } from '../utils/contacts.js';

interface SidebarProps {
  mailboxes: Mailbox[];
  config: ClientConfig;
  nav: NavTarget | null;
  collapsed: boolean;
  mobileOpen: boolean;
  draftsCount: number;
  unreadCountByContact: Record<string, number>;
  workflowCountByStatus: Record<WorkflowStatus, number>;
  onCloseMobile: () => void;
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

export function Sidebar({
  mailboxes,
  config,
  nav,
  collapsed,
  mobileOpen,
  draftsCount,
  unreadCountByContact,
  workflowCountByStatus,
  onCloseMobile,
  onNavigate,
  onCompose,
}: SidebarProps) {
  const quickAliases = getQuickAliases(config);

  const handleNav = (target: NavTarget) => {
    onNavigate(target);
    onCloseMobile();
  };

  const handleCompose = (to?: string) => {
    onCompose(to);
    onCloseMobile();
  };

  const renderContent = (isCompact: boolean, isMobileDrawer: boolean) => (
    <aside
      className={`shrink-0 border-r border-[var(--border)] bg-[var(--bg)] flex flex-col transition-all duration-150 select-none ${
        isMobileDrawer
          ? 'w-68 h-full px-3 py-3 shadow-2xl'
          : isCompact
            ? 'w-16 items-center px-2 py-3'
            : 'w-60 px-3 py-3'
      }`}
    >
      {isMobileDrawer && (
        <div className="flex items-center justify-between pb-3 mb-2 border-b border-[var(--border)]">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <span className="w-6 h-6 rounded-lg bg-[var(--accent)] text-white flex items-center justify-center text-xs font-bold">
              Q
            </span>
            <span>Quartz Mail</span>
          </div>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation"
            className="p-1.5 rounded-lg text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <button
        type="button"
        onClick={() => handleCompose()}
        title="Compose (c)"
        className={`flex items-center justify-center gap-2.5 rounded-2xl bg-[var(--accent-bg)] text-[var(--accent)] hover:brightness-95 dark:hover:brightness-110 font-medium shadow-xs transition cursor-pointer ${
          isCompact ? 'w-11 h-11 p-0' : 'px-5 py-3 w-fit mb-4'
        }`}
      >
        <Pencil className="w-4 h-4 shrink-0" />
        {!isCompact && <span className="text-sm">Compose</span>}
      </button>

      <nav className={`flex-1 overflow-y-auto space-y-0.5 ${isCompact ? 'mt-4 w-full' : ''}`} aria-label="Mailboxes">
        {mailboxes.map((mb) => {
          const Icon = getMailboxIcon(mb.role);
          const isActive = nav?.kind === 'mailbox' && nav.mailboxId === mb.id;
          const badge = mb.role === 'drafts' ? draftsCount : mb.unreadThreads || mb.unreadEmails;

          return (
            <button
              key={mb.id}
              type="button"
              onClick={() => handleNav({ kind: 'mailbox', mailboxId: mb.id })}
              title={mb.name}
              className={`w-full flex items-center gap-3 rounded-r-full transition-colors cursor-pointer ${
                isCompact ? 'justify-center px-0 py-2.5 rounded-full' : 'px-3.5 py-2 text-sm'
              } ${
                isActive
                  ? 'bg-[var(--surface-active)] text-[var(--accent)] font-semibold'
                  : 'text-[var(--fg)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              {!isCompact && (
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
          onClick={() => handleNav({ kind: 'starred' })}
          title="Starred"
          className={`w-full flex items-center gap-3 rounded-r-full transition-colors cursor-pointer ${
            isCompact ? 'justify-center px-0 py-2.5 rounded-full' : 'px-3.5 py-2 text-sm'
          } ${
            nav?.kind === 'starred'
              ? 'bg-[var(--surface-active)] text-[var(--accent)] font-semibold'
              : 'text-[var(--fg)] hover:bg-[var(--surface-hover)]'
          }`}
        >
          <Star className="w-4 h-4 shrink-0" />
          {!isCompact && <span className="truncate flex-1 text-left">Starred</span>}
        </button>

        <div className={`pt-5 ${isCompact ? 'border-t border-[var(--border)] mt-3' : ''}`}>
          {!isCompact && (
            <div className="px-3.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-subtle)]">
              Agent Status
            </div>
          )}
          {WORKFLOW_STATUSES.map((status) => {
            const meta = WORKFLOW_STATUS_META[status];
            const isActive = nav?.kind === 'workflow' && nav.status === status;
            const count = workflowCountByStatus[status] ?? 0;
            return (
              <button
                key={status}
                type="button"
                onClick={() => handleNav({ kind: 'workflow', status })}
                title={`${meta.label} (${meta.keyword})`}
                className={`w-full flex items-center gap-3 rounded-r-full transition-colors cursor-pointer ${
                  isCompact ? 'justify-center px-0 py-2.5 rounded-full relative' : 'px-3.5 py-1.5 text-sm'
                } ${
                  isActive
                    ? 'bg-[var(--surface-active)] text-[var(--accent)] font-semibold'
                    : 'text-[var(--fg)] hover:bg-[var(--surface-hover)]'
                }`}
              >
                <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${meta.dotClass}`} />
                {!isCompact && (
                  <>
                    <span className="truncate flex-1 text-left">{meta.label}</span>
                    {count > 0 && (
                      <span className="text-xs font-semibold tabular-nums text-[var(--fg-muted)]">
                        {count}
                      </span>
                    )}
                  </>
                )}
              </button>
            );
          })}
        </div>

        {quickAliases.length > 0 && (
          <div className={`pt-5 ${isCompact ? 'border-t border-[var(--border)] mt-3' : ''}`}>
            {!isCompact && (
              <div className="px-3.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-subtle)]">
                Quick Contacts
              </div>
            )}
            {quickAliases.map((alias) => {
              const isActive = nav?.kind === 'contact' && nav.email === alias.email;
              const unreadCount = unreadCountByContact[alias.email.toLowerCase()] ?? 0;
              return (
                <button
                  key={alias.email}
                  type="button"
                  onClick={() => handleNav({ kind: 'contact', email: alias.email, shorthand: alias.shorthand })}
                  title={`${alias.shorthand} (${alias.email})`}
                  className={`w-full flex items-center gap-2.5 rounded-r-full transition-colors cursor-pointer ${
                    isCompact ? 'justify-center px-0 py-2 rounded-full relative' : 'px-3.5 py-1.5 text-sm'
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
                  {!isCompact && (
                    <>
                      <span className="truncate flex-1 text-left">{alias.shorthand}</span>
                      {unreadCount > 0 && (
                        <span className="text-xs font-semibold tabular-nums text-[var(--accent)]">
                          {unreadCount}
                        </span>
                      )}
                    </>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </nav>

      {!isCompact && (
        <div className="pt-3 border-t border-[var(--border)] px-2 text-xs text-[var(--fg-muted)] truncate">
          {config.accountEmail}
        </div>
      )}
    </aside>
  );

  return (
    <>
      {/* Desktop rail */}
      <div className="hidden md:flex shrink-0 h-full">{renderContent(collapsed, false)}</div>

      {/* Mobile slide-over drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            onClick={onCloseMobile}
            aria-hidden="true"
            className="fixed inset-0 bg-slate-950/50 backdrop-blur-[1px]"
          />
          <div className="relative z-10 h-full">{renderContent(false, true)}</div>
        </div>
      )}
    </>
  );
}
