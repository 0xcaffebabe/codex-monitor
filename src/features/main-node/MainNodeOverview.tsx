import { LayoutGrid, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import type { MainNodeSession } from '../../control-types';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import type { useTaskWatches } from '../attention/useTaskWatches';
import { sessionExecutionCount } from './ExecutionCount';
import { MainNodeExecutionDetail, MainNodeExecutionRecords } from './MainNodeExecutionRecords';
import { MainNodeSessionList } from './MainNodeSessionList';
import type { ExecutionSelection } from './useMainNodeExecutions';
import type { useMainNodeSessionList } from './useMainNodeSessionList';

export function MainNodeOverview({
  user,
  revision,
  targetLabel,
  online,
  workspaces,
  list,
  selected,
  taskWatches,
  link,
  onFollow,
  onClose,
}: {
  user: User;
  revision: string;
  targetLabel: string;
  online: boolean;
  workspaces: ManagedWorkspace[];
  list: ReturnType<typeof useMainNodeSessionList>;
  selected?: string;
  taskWatches: ReturnType<typeof useTaskWatches>;
  link: (id: string) => string;
  onFollow: (event: MouseEvent<HTMLAnchorElement>, url: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const [parent, setParent] = useState<MainNodeSession>();
  const [execution, setExecution] = useState<ExecutionSelection>();
  const currentParent = parent && (list.sessions.find(({ id }) => id === parent.id) ?? parent);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="running-overview-dialog main-node-overview"
      aria-labelledby={headingId}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      <header className="running-overview-header">
        <h2 id={headingId}>
          <LayoutGrid size={19} aria-hidden="true" /> 任务全览
        </h2>
        <span className="main-node-overview-target" title={targetLabel}>
          {targetLabel}
        </span>
        <button
          autoFocus
          type="button"
          className="secondary main-node-overview-close"
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
          <span>退出全览</span>
        </button>
      </header>
      <MainNodeSessionList
        searchRef={searchRef}
        list={list}
        online={online}
        selected={selected}
        link={link}
        onFollow={onFollow}
        table={{ openFor: parent?.id, onOpenChildren: setParent }}
      />
      {currentParent && (
        <MainNodeExecutionRecords
          key={currentParent.id}
          revision={revision}
          sessionId={currentParent.id}
          sessionTitle={currentParent.title || '未命名会话'}
          online={online}
          executionCount={sessionExecutionCount(currentParent, online, list.cached)}
          sheet={{
            open: true,
            onClose: () => {
              setExecution(undefined);
              setParent(undefined);
            },
          }}
          onOpen={setExecution}
        />
      )}
      {execution && (
        <MainNodeExecutionDetail
          key={JSON.stringify([execution.workspaceId, execution.sessionId])}
          execution={execution}
          workspace={workspaces.find(({ id }) => id === execution.workspaceId)}
          user={user}
          taskWatches={taskWatches}
          onClose={() => setExecution(undefined)}
        />
      )}
    </dialog>
  );
}
