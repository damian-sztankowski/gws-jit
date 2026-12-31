import { useState, useEffect, useCallback } from 'react';

export type ColorScheme = 'dark' | 'light';

function readInitialScheme(): ColorScheme {
  try {
    const stored = localStorage.getItem('color-scheme');
    if (stored === 'light' || stored === 'dark') {
      return stored;
    }
  } catch {
    // Ignore restricted storage
  }
  const metaContent = document
    .querySelector('meta[name="color-scheme"]')
    ?.getAttribute('content');
  if (metaContent === 'light' || metaContent === 'dark') {
    return metaContent;
  }
  return 'light';
}

function applySchemeToMeta(scheme: ColorScheme): void {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute('content', scheme);
  }
}

export function useColorScheme(): {
  scheme: ColorScheme;
  toggleScheme: () => void;
  setScheme: (next: ColorScheme) => void;
} {
  const [scheme, setSchemeState] = useState<ColorScheme>(readInitialScheme);

  useEffect(() => {
    applySchemeToMeta(scheme);
  }, [scheme]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'color-scheme' && (e.newValue === 'light' || e.newValue === 'dark')) {
        setSchemeState(e.newValue);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const setScheme = useCallback((next: ColorScheme) => {
    setSchemeState(next);
    applySchemeToMeta(next);
    try {
      localStorage.setItem('color-scheme', next);
    } catch {
      // Theme still applies in memory if storage is blocked
    }
  }, []);

  const toggleScheme = useCallback(() => {
    setScheme(scheme === 'dark' ? 'light' : 'dark');
  }, [scheme, setScheme]);

  return { scheme, toggleScheme, setScheme };
}
