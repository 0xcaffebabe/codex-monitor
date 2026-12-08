import { PanelsLeftBottom } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../../shared/format';

export function SessionPanes({
  split,
  className,
  onCloseDrawer,
  children,
}: {
  split: boolean;
  className?: string;
  onCloseDrawer?: () => void;
  children: ReactNode;
}) {
  return (
    <div className={cx('content', split && 'split', className)}>
      {onCloseDrawer && (
        <button
          type="button"
          className="session-list-backdrop desktop-only"
          aria-label="关闭会话列表"
          onClick={onCloseDrawer}
        />
      )}
      {children}
    </div>
  );
}

export function SessionListToggle({ visible, onToggle }: { visible: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className={cx('icon-button desktop-only', visible && 'active')}
      title={visible ? '收起会话列表' : '展开会话列表'}
      aria-label="切换会话列表"
      aria-expanded={visible}
      aria-controls="workspace-sessions"
      onClick={onToggle}
    >
      <PanelsLeftBottom size={18} />
    </button>
  );
}
