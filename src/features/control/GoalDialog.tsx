import { Target, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef } from 'react';
import type { User } from '../../types';
import { CommandButton } from './CommandButton';
import { goalDuration, goalStatuses } from './goal';
import { PromptForm } from './PromptForm';
import type { Receipt, SessionGoal } from '../../control-types';

export function GoalDialog({
  user,
  threadId,
  workspaceId,
  goal,
  error,
  onRefresh,
  onClose,
  onDone,
}: {
  user: User;
  threadId: string;
  workspaceId?: string;
  goal: SessionGoal | null | undefined;
  error: string;
  onRefresh: () => void;
  onClose: () => void;
  onDone: (receipt: Receipt) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="control-dialog goal-dialog"
      closedby="any"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <header>
        <Target size={22} aria-hidden="true" />
        <h2 id={titleId}>目标管理</h2>
        <button type="button" className="icon-button" title="关闭目标管理" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      <p className="control-hint">设置目标后，Codex 会持续执行，直到完成、暂停或遇到阻碍。</p>
      {error && (
        <p className="control-error" role="alert">
          {error}{' '}
          <button className="secondary" onClick={onRefresh}>
            重试
          </button>
        </p>
      )}
      <div className="current-goal" aria-label="当前目标">
        {goal === undefined ? (
          '正在读取目标…'
        ) : goal === null ? (
          '此会话尚未设置目标。'
        ) : (
          <>
            <strong>{goalStatuses[goal.status] || goal.status}</strong>
            <p>{goal.objective}</p>
            <small>
              {Number(goal.tokensUsed || 0).toLocaleString()} tokens · 已执行{' '}
              {goalDuration(goal.timeUsedSeconds)}
            </small>
          </>
        )}
      </div>
      {goal && (
        <div className="goal-actions">
          {goal.status === 'active' && (
            <CommandButton
              user={user}
              threadId={threadId}
              workspaceId={workspaceId}
              command="goal.pause"
              label="暂停目标"
              onDone={onDone}
            />
          )}
          {['paused', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status) && (
            <CommandButton
              user={user}
              threadId={threadId}
              workspaceId={workspaceId}
              command="goal.resume"
              label="继续目标"
              onDone={onDone}
            />
          )}
          <CommandButton
            user={user}
            threadId={threadId}
            workspaceId={workspaceId}
            command="goal.clear"
            label="清除目标"
            onDone={onDone}
          />
        </div>
      )}
      {goal !== undefined && (
        <PromptForm
          workspaceId={workspaceId}
          storageKey={`codex-monitor.draft.${user.id}.${threadId}.goal`}
          url={`/api/sessions/${encodeURIComponent(threadId)}/commands`}
          extra={{ command: 'goal.set' }}
          inputLabel="目标内容"
          initialPrompt={goal?.objective || ''}
          maxLength={4000}
          label={goal ? '保存修改并执行' : '设置目标并执行'}
          enabled={!error && goal !== undefined}
          onAccepted={onDone}
        />
      )}
    </dialog>
  );
}
