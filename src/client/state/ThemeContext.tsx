import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type EffectiveTheme = 'light' | 'dark';

interface ThemeContextValue {
  effective: EffectiveTheme;
  isDark: boolean;
  toggle: () => void;
}

function getSystemScheme(): EffectiveTheme {
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function getEffectiveScheme(): EffectiveTheme {
  if (typeof document === 'undefined') return 'light';
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content;
  if (meta === 'light' || meta === 'dark') return meta;
  return getSystemScheme();
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [effective, setEffective] = useState<EffectiveTheme>(() => getEffectiveScheme());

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

  const toggle = useCallback(() => {
    setEffective((prev) => {
      const target: EffectiveTheme = prev === 'dark' ? 'light' : 'dark';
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
      return target;
    });
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ effective, isDark: effective === 'dark', toggle }),
    [effective, toggle],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
}
