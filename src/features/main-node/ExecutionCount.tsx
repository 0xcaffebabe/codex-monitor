import { List } from 'lucide-react';
import type { MainNodeExecutionCount, MainNodeSession } from '../../control-types';
import type { ExecutionCountState } from './useMainNodeExecutionCounts';

const unavailable = {
  loading: '正在读取执行记录条数',
  available: '执行记录条数暂不可读',
  'source-offline': '主节点离线，执行记录条数未知',
  'source-upgrade': '更新主节点 Client 后可读取执行记录条数',
  'source-unavailable': '执行记录条数暂不可读',
  'server-upgrade': '更新 Monitor Server 后可读取执行记录条数',
};

export type ExecutionCountProps = { count?: MainNodeExecutionCount; state: ExecutionCountState };

export function executionCountDescription({ count, state }: ExecutionCountProps) {
  return count
    ? `${state === 'available' ? '' : '上次读取 '}${count.limited ? '至少 ' : ''}${count.count} 条执行记录`
    : unavailable[state];
}

export function sessionExecutionCount(
  session: MainNodeSession,
  online: boolean,
  cached: boolean,
): ExecutionCountProps {
  return {
    count: session.executionCount,
    state: !online ? 'source-offline' : cached ? 'source-unavailable' : session.executionState,
  };
}

export function ExecutionCount({
  count,
  state,
  descriptionId,
  icon = false,
}: ExecutionCountProps & { descriptionId?: string; icon?: boolean }) {
  const stale = !!count && state !== 'available';
  const text = count ? `${stale ? '上次 ' : ''}${count.count}${count.limited ? '+' : ''}` : '—';
  const label = executionCountDescription({ count, state });
  return (
    <>
      <span className="main-node-execution-count" aria-hidden="true" title={label}>
        {icon && <List size={12} />}
        {text}
      </span>
      {descriptionId && (
        <span id={descriptionId} hidden>
          {label}
        </span>
      )}
    </>
  );
}
