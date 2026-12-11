import { Moon, Sun } from 'lucide-react';

export function ThemeToggle({ dark, setDark }: { dark: boolean; setDark: (value: boolean) => void }) {
  const label = dark ? '切换浅色模式' : '切换深色模式';
  return (
    <button type="button" className="icon-button" aria-label={label} title={label} onClick={() => setDark(!dark)}>
      {dark ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
    </button>
  );
}
