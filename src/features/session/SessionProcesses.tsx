import { X } from 'lucide-react';
import { useId, useLayoutEffect, useRef } from 'react';
import { useSessionProcesses } from './useSessionProcesses';

export function SessionProcesses({
  sessionId,
  workspaceId,
  workspaceName,
  onClose,
}: {
  sessionId: string;
  workspaceId?: string;
  workspaceName?: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const { preview, selected, results, busy, error, scan, cleanup, toggle } = useSessionProcesses(
    sessionId,
    workspaceId,
  );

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
        {busy && (
          <p role="status">{busy === 'scan' ? '正在扫描会话进程…' : '正在终止选中的进程…'}</p>
        )}
        {error && (
          <p className="alert error" role="alert">
            {error}
          </p>
        )}
        {preview?.processes.length === 0 && <p role="status">未找到可清理的会话进程。</p>}
        {!!preview?.processes.length && (
          <>
            <p>请确认要终止的进程。进程中未保存的工作可能丢失。</p>
            <ul aria-label="可清理的进程">
              {preview.processes.map(({ pid, name }) => (
                <li key={pid}>
                  <label>
                    <input
                      type="checkbox"
                      checked={selected.has(pid)}
                      onChange={(event) => toggle(pid, event.target.checked)}
                    />
                    <span>{name}</span>
                    <small>PID {pid}</small>
                  </label>
                </li>
              ))}
            </ul>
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
          {!!preview?.processes.length && (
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
