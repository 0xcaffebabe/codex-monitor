import { X } from 'lucide-react';
import { useId, useLayoutEffect, useRef } from 'react';
import { Status } from '../../shared/ui/Status';
import type { SessionProcess } from '../../types';
import { useProcessCleanup } from './useProcessCleanup';

function ProcessList({
  processes,
  selected,
  toggle,
}: {
  processes: SessionProcess[];
  selected: ReadonlySet<number>;
  toggle: (pids: number[], checked: boolean) => void;
}) {
  return (
    <ul aria-label="可清理的进程">
      {processes.map(({ pid, name }) => (
        <li key={pid}>
          <label>
            <input
              type="checkbox"
              checked={selected.has(pid)}
              onChange={(event) => toggle([pid], event.target.checked)}
            />
            <span>{name}</span>
            <small>PID {pid}</small>
          </label>
        </li>
      ))}
    </ul>
  );
}

export function ProcessCleanup({
  sessionId,
  workspaceId,
  workspaceName,
  onClose,
}: {
  sessionId?: string;
  workspaceId?: string;
  workspaceName?: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const {
    sessionProcesses,
    workspacePreview,
    selected,
    results,
    busy,
    error,
    scan,
    cleanup,
    toggle,
  } = useProcessCleanup(sessionId, workspaceId);
  const candidateCount =
    sessionProcesses?.length ??
    workspacePreview?.groups.reduce((total, group) => total + group.processes.length, 0);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className="session-information session-processes"
      aria-labelledby={heading}
      onCancel={(event) => {
        event.preventDefault();
        if (busy !== 'cleanup') onClose();
      }}
    >
      <header>
        <h2 id={heading}>清理残留进程</h2>
        <button
          type="button"
          className="icon-button"
          title="关闭进程清理"
          autoFocus
          disabled={busy === 'cleanup'}
          onClick={onClose}
        >
          <X size={19} />
        </button>
      </header>
      <div className="session-processes-body">
        {workspaceName && <p className="muted">{workspaceName}</p>}
        {busy && <p role="status">{busy === 'scan' ? '正在扫描进程…' : '正在终止选中的进程…'}</p>}
        {error && (
          <p className="alert error" role="alert">
            {error}
          </p>
        )}
        {candidateCount === 0 && <p role="status">未找到可清理的会话进程。</p>}
        {!!candidateCount && (
          <>
            <p>
              {workspacePreview ? '请按会话勾选要终止的进程。' : '请确认要终止的进程。'}
              进程中未保存的工作可能丢失。
            </p>
            {workspacePreview?.truncated && (
              <p className="help">本次显示前 {candidateCount} 个进程。清理后可重新扫描。</p>
            )}
            {sessionProcesses && (
              <ProcessList processes={sessionProcesses} selected={selected} toggle={toggle} />
            )}
            {workspacePreview && (
              <div className="session-process-groups">
                {workspacePreview.groups.map(({ session, processes }) => {
                  const pids = processes.map(({ pid }) => pid);
                  const count = pids.filter((pid) => selected.has(pid)).length;
                  return (
                    <fieldset key={session.id}>
                      <legend>{session.title}</legend>
                      <div className="session-process-group-meta">
                        <Status status={session.status} />
                        {session.project && <span className="muted">{session.project}</span>}
                      </div>
                      <label className="session-process-group-select">
                        <input
                          type="checkbox"
                          aria-label={`选择会话「${session.title}」的全部进程`}
                          checked={count === pids.length}
                          ref={(element) => {
                            if (element) element.indeterminate = count > 0 && count < pids.length;
                          }}
                          onChange={(event) => toggle(pids, event.target.checked)}
                        />
                        本会话全部进程
                      </label>
                      <ProcessList processes={processes} selected={selected} toggle={toggle} />
                    </fieldset>
                  );
                })}
              </div>
            )}
          </>
        )}
        {results && (
          <div role="status">
            <p>已终止 {results.filter(({ status }) => status === 'stopped').length} 个进程。</p>
            {results
              .filter(({ status }) => status !== 'stopped')
              .map(({ pid, status }) => (
                <p key={pid}>
                  PID {pid}{' '}
                  {status === 'skipped' ? '已退出或无法确认身份，已跳过' : '未能确认已退出'}。
                </p>
              ))}
          </div>
        )}
        <footer>
          <button type="button" disabled={!!busy} onClick={() => void scan()}>
            重新扫描
          </button>
          {!!candidateCount && (
            <button
              type="button"
              className="text-danger"
              disabled={!selected.size || !!busy}
              onClick={() => void cleanup()}
            >
              终止所选（{selected.size}）
            </button>
          )}
        </footer>
      </div>
    </dialog>
  );
}
