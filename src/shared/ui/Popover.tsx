import { X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export function Popover({
  label,
  panelLabel = label,
  displayLabel = label,
  description,
  icon,
  suffix,
  children,
  disabled = false,
  active = false,
  className = '',
  panelClassName = '',
  placement = 'above',
  onOpen,
}: {
  label: string;
  panelLabel?: string;
  displayLabel?: string;
  description?: string;
  icon?: ReactNode;
  suffix?: ReactNode;
  children: (close: () => void, open: boolean) => ReactNode;
  disabled?: boolean;
  active?: boolean;
  className?: string;
  panelClassName?: string;
  placement?: 'above' | 'below' | 'auto';
  onOpen?: () => void;
}) {
  const anchored = placement === 'auto';
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => {
    if (panel.current?.matches(':popover-open')) {
      panel.current.hidePopover();
      if (placement !== 'above') trigger.current?.focus({ preventScroll: true });
    }
  };
  useLayoutEffect(() => {
    if (!open || !panel.current || !trigger.current) return;
    const element = panel.current;
    const position = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!anchor) return;
      const viewport = window.visualViewport;
      const viewportBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight);
      if (anchored) {
        const gutter = 12;
        const gap = 6;
        const viewportTop = viewport?.offsetTop ?? 0;
        const viewportLeft = viewport?.offsetLeft ?? 0;
        const viewportWidth = viewport?.width ?? innerWidth;
        element.style.maxWidth = `${Math.max(0, viewportWidth - 2 * gutter)}px`;
        const roomBelow = Math.max(0, viewportBottom - anchor.bottom - gap - gutter);
        const roomAbove = Math.max(0, anchor.top - viewportTop - gap - gutter);
        const desired = Math.min(560, element.scrollHeight + element.offsetHeight - element.clientHeight);
        const fitsBelow = desired <= roomBelow || roomBelow >= roomAbove;
        const height = Math.min(560, fitsBelow ? roomBelow : roomAbove);
        element.style.setProperty('--popover-height', `${height}px`);
        const left = Math.max(
          viewportLeft + gutter,
          Math.min(anchor.right - element.offsetWidth, viewportLeft + viewportWidth - gutter - element.offsetWidth),
        );
        const top = fitsBelow ? anchor.bottom + gap : anchor.top - gap - element.offsetHeight;
        element.style.left = `${left}px`;
        element.style.top = `${Math.max(viewportTop + gutter, top)}px`;
        return;
      }
      const below = placement === 'below';
      const left = below ? anchor.right - element.offsetWidth : anchor.left;
      element.style.left = `${Math.max(12, Math.min(left, innerWidth - element.offsetWidth - 12))}px`;
      element.style.top = `${below ? anchor.bottom + 6 : Math.max(12, anchor.top - element.offsetHeight - 8)}px`;
      element.style.setProperty(
        '--popover-bottom',
        `${Math.max(12, innerHeight - (viewport?.height ?? innerHeight) - (viewport?.offsetTop ?? 0) + 12)}px`,
      );
      element.style.setProperty(
        '--popover-height',
        `${Math.min(560, below ? Math.max(0, viewportBottom - anchor.bottom - 18) : (viewport?.height ?? innerHeight) - 24)}px`,
      );
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(element);
    if (anchored) observer.observe(trigger.current);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    window.visualViewport?.addEventListener('resize', position);
    if (anchored) window.visualViewport?.addEventListener('scroll', position);
    const focusTarget = window.matchMedia('(max-width: 760px)').matches
      ? element
      : (element.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled)') ??
        element.querySelector<HTMLElement>('button:not(:disabled)'));
    focusTarget?.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      window.visualViewport?.removeEventListener('resize', position);
      window.visualViewport?.removeEventListener('scroll', position);
    };
  }, [open, placement, anchored]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`composer-tool ${className}${active ? ' is-active' : ''}`}
        popoverTarget={id}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-description={description ?? (displayLabel === label ? undefined : displayLabel)}
        title={description ? `${label}：${description}` : label}
        disabled={disabled}
        onClick={anchored ? (event) => event.currentTarget.focus({ preventScroll: true }) : undefined}
      >
        {icon}
        {displayLabel && <span className="composer-tool-label">{displayLabel}</span>}
        {suffix}
        {active && <span className="composer-tool-dot" />}
      </button>
      <div
        id={id}
        ref={panel}
        popover="auto"
        role={open ? 'dialog' : undefined}
        aria-label={panelLabel}
        className={['composer-popover', anchored && 'composer-popover-anchored', panelClassName].filter(Boolean).join(' ')}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || !(event.target instanceof Element)) return;
          const nested = event.currentTarget.parentElement?.closest('.composer-popover-anchored:popover-open');
          if (!(anchored || nested) || event.target.closest(':popover-open, dialog[open]') !== event.currentTarget) return;
          event.preventDefault();
          event.stopPropagation();
          const child = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(':popover-open')).at(-1);
          if (child) child.hidePopover();
          else close();
        }}
        onToggle={(event) => {
          if (event.target !== event.currentTarget) return;
          const nextOpen = (event.nativeEvent as ToggleEvent).newState === 'open';
          setOpen(nextOpen);
          if (nextOpen) onOpen?.();
        }}
      >
        <header className="composer-popover-heading">
          <strong>{panelLabel}</strong>
          <button type="button" className="icon-button" aria-label={`关闭${panelLabel}`} onClick={close}>
            <X size={16} />
          </button>
        </header>
        {children(close, open)}
      </div>
    </>
  );
}
