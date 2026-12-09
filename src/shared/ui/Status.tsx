import type { SessionStatus } from '../../types';
import type { PendingSessionInteraction } from '../../attention-types';

export type DisplayStatus = SessionStatus | 'pending-approval' | 'pending-input';
const statusLabel: Record<DisplayStatus, string> = {
  running: '进行中',
  waiting: '等待确认',
  'pending-approval': '待审批',
  'pending-input': '待答复',
  completed: '已完成',
  interrupted: '已中断',
  failed: '执行失败',
  idle: '待续',
  stale: '状态待确认',
};
export function pendingStatus(interaction?: PendingSessionInteraction) {
  if (interaction?.approval) return 'pending-approval';
  if (interaction?.questions?.length) return 'pending-input';
}

export function Status({ status, dot = false }: { status: DisplayStatus; dot?: boolean }) {
  const label = statusLabel[status];
  return (
    <span
      className={`status ${status}${dot ? ' status-dot' : ''}`}
      role={dot ? 'img' : undefined}
      aria-label={dot ? label : undefined}
      title={dot ? label : undefined}
    >
      <span />
      {!dot && label}
    </span>
  );
}
