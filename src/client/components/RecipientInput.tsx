import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from 'react';
import { X } from 'lucide-react';
import type { ClientConfig } from '../../shared/config-types.js';
import type { EmailAddress } from '../../shared/jmap-types.js';
import { expandRecipientToken, resolveDisplayContact } from '../utils/contacts.js';

export interface ContactSuggestion {
  shorthand: string;
  label: string;
  email: string;
  initial: string;
  color: string;
}

export interface RecipientInputProps {
  config: ClientConfig;
  knownContacts: EmailAddress[];
  toList: EmailAddress[];
  ccList: EmailAddress[];
  toQuery: string;
  ccQuery: string;
  focused: boolean;
  onFocusedChange: (focused: boolean) => void;
  onToListChange: (next: EmailAddress[]) => void;
  onCcListChange: (next: EmailAddress[]) => void;
  onToQueryChange: (q: string) => void;
  onCcQueryChange: (q: string) => void;
  toInputRef: RefObject<HTMLInputElement | null>;
  onResolvePendingRef?: RefObject<(() => { to: EmailAddress[]; cc: EmailAddress[] }) | null>;
}

export function RecipientInput({
  config,
  knownContacts,
  toList,
  ccList,
  toQuery,
  ccQuery,
  focused,
  onFocusedChange,
  onToListChange,
  onCcListChange,
  onToQueryChange,
  onCcQueryChange,
  toInputRef,
  onResolvePendingRef,
}: RecipientInputProps) {
  const [showCc, setShowCc] = useState(() => ccList.length > 0);
  const [activeField, setActiveField] = useState<'to' | 'cc'>('to');
  const [highlightIdx, setHighlightIdx] = useState(0);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const ccInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (ccList.length > 0) setShowCc(true);
  }, [ccList.length]);

  const directory = useMemo<ContactSuggestion[]>(() => {
    const seen = new Set<string>([config.accountEmail.toLowerCase()]);
    const out: ContactSuggestion[] = [];

    for (const alias of config.aliases) {
      const email = alias.email.toLowerCase();
      if (seen.has(email)) continue;
      seen.add(email);
      const display = resolveDisplayContact({ name: alias.label, email }, config);
      out.push({
        shorthand: display.shorthand,
        label: alias.label || display.shorthand,
        email,
        initial: display.initial,
        color: display.color,
      });
    }

    for (const addr of knownContacts) {
      const email = (addr.email || '').trim().toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      const display = resolveDisplayContact(addr, config);
      out.push({
        shorthand: display.shorthand,
        label: addr.name?.trim() || display.shorthand,
        email,
        initial: display.initial,
        color: display.color,
      });
    }

    return out;
  }, [config, knownContacts]);

  const getSuggestionsFor = (field: 'to' | 'cc', rawQuery: string): ContactSuggestion[] => {
    const q = rawQuery.trim().toLowerCase();
    if (!q) return [];
    const selected = field === 'to' ? toList : ccList;
    const selectedEmails = new Set(selected.map((a) => a.email.toLowerCase()));
    return directory
      .filter(
        (c) =>
          !selectedEmails.has(c.email) &&
          (c.shorthand.toLowerCase().includes(q) || c.label.toLowerCase().includes(q) || c.email.includes(q)),
      )
      .slice(0, 6);
  };

  const currentQuery = activeField === 'to' ? toQuery : ccQuery;
  const suggestions = useMemo(
    () => getSuggestionsFor(activeField, currentQuery),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeField, currentQuery, directory, toList, ccList],
  );

  useEffect(() => {
    setHighlightIdx(0);
  }, [currentQuery, activeField]);

  // Expose pending-recipient resolver so Submit commits highlighted suggestion for BOTH To and Cc
  useEffect(() => {
    if (!onResolvePendingRef) return;
    onResolvePendingRef.current = () => {
      const finalTo = [...toList];
      if (toQuery.trim()) {
        const picked = activeField === 'to' ? suggestions[highlightIdx] : getSuggestionsFor('to', toQuery)[0];
        const resolved = picked
          ? { name: picked.label, email: picked.email }
          : expandRecipientToken(toQuery, config);
        if (resolved && !finalTo.some((x) => x.email.toLowerCase() === resolved.email.toLowerCase())) {
          finalTo.push(resolved);
        }
      }

      const finalCc = [...ccList];
      if (ccQuery.trim()) {
        const picked = activeField === 'cc' ? suggestions[highlightIdx] : getSuggestionsFor('cc', ccQuery)[0];
        const resolved = picked
          ? { name: picked.label, email: picked.email }
          : expandRecipientToken(ccQuery, config);
        if (resolved && !finalCc.some((x) => x.email.toLowerCase() === resolved.email.toLowerCase())) {
          finalCc.push(resolved);
        }
      }
      return { to: finalTo, cc: finalCc };
    };
  });

  const addRecipient = (field: 'to' | 'cc', addr: EmailAddress) => {
    const list = field === 'to' ? toList : ccList;
    const onChange = field === 'to' ? onToListChange : onCcListChange;
    if (!list.some((x) => x.email.toLowerCase() === addr.email.toLowerCase())) {
      onChange([...list, addr]);
    }
    if (field === 'to') onToQueryChange('');
    else onCcQueryChange('');
  };

  const removeRecipient = (field: 'to' | 'cc', email: string) => {
    const list = field === 'to' ? toList : ccList;
    const onChange = field === 'to' ? onToListChange : onCcListChange;
    onChange(list.filter((x) => x.email.toLowerCase() !== email.toLowerCase()));
  };

  const commitQueryOrSuggestion = (field: 'to' | 'cc'): boolean => {
    const q = (field === 'to' ? toQuery : ccQuery).trim();
    if (!q) return false;
    const listSuggestions = field === activeField ? suggestions : getSuggestionsFor(field, q);
    const picked = field === activeField ? listSuggestions[highlightIdx] : listSuggestions[0];
    if (picked) {
      addRecipient(field, { name: picked.label, email: picked.email });
      return true;
    }
    const expanded = expandRecipientToken(q, config);
    if (expanded) {
      addRecipient(field, expanded);
      return true;
    }
    return false;
  };

  const handleKeyDown = (field: 'to' | 'cc', e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && suggestions.length > 0) {
      e.preventDefault();
      setHighlightIdx((i) => (i + 1) % suggestions.length);
      return;
    }
    if (e.key === 'ArrowUp' && suggestions.length > 0) {
      e.preventDefault();
      setHighlightIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
      return;
    }
    if (e.key === 'Tab' || e.key === 'Enter' || e.key === ',') {
      const q = (field === 'to' ? toQuery : ccQuery).trim();
      if (q) {
        e.preventDefault();
        commitQueryOrSuggestion(field);
      }
      return;
    }
    if (e.key === 'Backspace' && !(field === 'to' ? toQuery : ccQuery)) {
      const list = field === 'to' ? toList : ccList;
      const last = list[list.length - 1];
      if (last) {
        removeRecipient(field, last.email);
      }
    }
  };

  const handleBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (containerRef.current?.contains(e.relatedTarget as Node | null)) {
      return;
    }
    if (toQuery.trim()) commitQueryOrSuggestion('to');
    if (ccQuery.trim()) commitQueryOrSuggestion('cc');
    onFocusedChange(false);
  };

  const renderChip = (field: 'to' | 'cc', addr: EmailAddress) => {
    const display = resolveDisplayContact(addr, config);
    return (
      <span
        key={addr.email}
        title={addr.email}
        className="inline-flex items-center gap-1.5 pl-1 pr-2 py-0.5 rounded-full border border-[var(--border)] bg-[var(--bg)] text-xs font-medium text-[var(--fg)]"
      >
        <span
          className="w-4 h-4 rounded-full text-[10px] font-semibold text-white flex items-center justify-center shrink-0"
          style={{ backgroundColor: display.color }}
        >
          {display.initial}
        </span>
        <span>{display.shorthand}</span>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => removeRecipient(field, addr.email)}
          aria-label={`Remove ${display.shorthand}`}
          className="text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer"
        >
          <X className="w-3 h-3" />
        </button>
      </span>
    );
  };

  const collapsedSummary = useMemo(() => {
    const toNames = toList.map((a) => resolveDisplayContact(a, config).shorthand);
    const ccNames = ccList.map((a) => resolveDisplayContact(a, config).shorthand);
    if (toNames.length === 0 && ccNames.length === 0) return null;
    return { toText: toNames.join(', '), ccText: ccNames.join(', ') };
  }, [ccList, config, toList]);

  return (
    <div ref={containerRef} onBlur={handleBlur} className="relative border-b border-[var(--border)] shrink-0">
      {!focused ? (
        <button
          type="button"
          onClick={() => {
            onFocusedChange(true);
            setActiveField('to');
            setTimeout(() => toInputRef.current?.focus(), 0);
          }}
          className="w-full px-4 py-2.5 text-left text-sm flex items-center gap-2 hover:bg-[var(--surface-hover)]/40 transition-colors cursor-text"
        >
          {collapsedSummary ? (
            <span className="truncate text-[var(--fg)]">
              {collapsedSummary.toText}
              {collapsedSummary.ccText && (
                <span className="text-[var(--fg-muted)] ml-2">Cc: {collapsedSummary.ccText}</span>
              )}
            </span>
          ) : (
            <span className="text-[var(--fg-subtle)]">Recipients</span>
          )}
        </button>
      ) : (
        <div className="px-4 py-2 space-y-1.5">
          {/* To row */}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-[var(--fg-muted)] shrink-0">To</span>
            {toList.map((a) => renderChip('to', a))}
            <input
              ref={toInputRef}
              type="text"
              value={toQuery}
              onFocus={() => setActiveField('to')}
              onChange={(e) => onToQueryChange(e.target.value)}
              onKeyDown={(e) => handleKeyDown('to', e)}
              placeholder={toList.length === 0 ? 'quartz, macmini…' : ''}
              className="flex-1 min-w-[120px] bg-transparent text-sm text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)] py-0.5"
            />
            {!showCc && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setShowCc(true);
                  setActiveField('cc');
                  setTimeout(() => ccInputRef.current?.focus(), 0);
                }}
                className="text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] cursor-pointer shrink-0"
              >
                Cc
              </button>
            )}
          </div>

          {/* Cc row */}
          {showCc && (
            <div className="flex items-center gap-2 flex-wrap pt-1.5 border-t border-[var(--border)]/60">
              <span className="text-xs text-[var(--fg-muted)] shrink-0">Cc</span>
              {ccList.map((a) => renderChip('cc', a))}
              <input
                ref={ccInputRef}
                type="text"
                value={ccQuery}
                onFocus={() => setActiveField('cc')}
                onChange={(e) => onCcQueryChange(e.target.value)}
                onKeyDown={(e) => handleKeyDown('cc', e)}
                placeholder={ccList.length === 0 ? 'Cc recipients' : ''}
                className="flex-1 min-w-[120px] bg-transparent text-sm text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)] py-0.5"
              />
            </div>
          )}
        </div>
      )}

      {/* Autocomplete dropdown */}
      {focused && suggestions.length > 0 && (
        <div className="absolute left-4 top-full mt-1 z-50 w-72 rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-xl py-1 overflow-hidden">
          {suggestions.map((s, idx) => (
            <button
              key={s.email}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                addRecipient(activeField, { name: s.label, email: s.email });
              }}
              onMouseEnter={() => setHighlightIdx(idx)}
              className={`w-full flex items-center gap-2.5 px-3 py-2 text-left transition-colors cursor-pointer ${
                idx === highlightIdx ? 'bg-[var(--surface-hover)]' : ''
              }`}
            >
              <span
                className="w-7 h-7 rounded-full text-xs font-semibold text-white flex items-center justify-center shrink-0"
                style={{ backgroundColor: s.color }}
              >
                {s.initial}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-[var(--fg)] truncate">{s.label}</div>
                <div className="text-xs text-[var(--fg-muted)] truncate">{s.email}</div>
              </div>
              {idx === highlightIdx && (
                <kbd className="px-1.5 py-0.5 rounded bg-[var(--bg)] border border-[var(--border)] text-[10px] text-[var(--fg-muted)] shrink-0">
                  Tab
                </kbd>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
