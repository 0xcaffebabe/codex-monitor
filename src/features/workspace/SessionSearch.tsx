import { Search, X } from 'lucide-react';
import type { RefObject } from 'react';

export function SessionSearch({
  inputRef,
  label,
  placeholder = label,
  value,
  onChange,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="search-box">
      <Search size={17} aria-hidden="true" />
      <input
        ref={inputRef}
        aria-label={label}
        aria-keyshortcuts="/"
        placeholder={placeholder}
        maxLength={200}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value ? (
        <button
          className="icon-button"
          type="button"
          title="清除搜索"
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
        >
          <X size={15} aria-hidden="true" />
        </button>
      ) : (
        <kbd aria-hidden="true">/</kbd>
      )}
    </div>
  );
}
