import { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';

function getSystemScheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function getEffectiveScheme(): 'light' | 'dark' {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content;
  if (meta === 'light' || meta === 'dark') return meta;
  return getSystemScheme();
}

export function ThemeToggle() {
  const [effective, setEffective] = useState<'light' | 'dark'>(() => getEffectiveScheme());

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setEffective(getEffectiveScheme());
    mq.addEventListener('change', sync);

    const onStorage = (e: StorageEvent) => {
      if (e.key === 'color-scheme') {
        const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
        if (meta) {
          meta.content = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
        }
        sync();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      mq.removeEventListener('change', sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const toggle = () => {
    const target: 'light' | 'dark' = effective === 'dark' ? 'light' : 'dark';
    const sys = getSystemScheme();
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    try {
      if (target === sys) {
        localStorage.removeItem('color-scheme');
        if (meta) meta.content = 'light dark';
      } else {
        localStorage.setItem('color-scheme', target);
        if (meta) meta.content = target;
      }
    } catch {
      if (meta) meta.content = target;
    }
    setEffective(target);
  };

  return (
    <button
      type="button"
      onClick={toggle}
      title={effective === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
      aria-label={effective === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
      className="p-2 rounded-lg text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-hover)] transition-colors cursor-pointer"
    >
      {effective === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
    </button>
  );
}
