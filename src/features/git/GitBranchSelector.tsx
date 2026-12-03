import { ChevronDown, GitBranch, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AttentionSession } from '../../attention-types';
import type { Session } from '../../types';
import { workspaceUrl } from '../../workspace-scope';
import { useGitBranches } from './useGitBranches';

type ProjectBranchLocation = {
  projectPath: string;
  workspaceName?: string;
  activeSessions?: AttentionSession[];
};

export function GitBranchSelector({
  projectId,
  workspaceId,
  ...location
}: ProjectBranchLocation & { projectId: string; workspaceId: string }) {
  const model = useGitBranches(workspaceUrl(`/api/control/projects/${projectId}/git`, workspaceId));
  const [open, setOpen] = useState(false);
  const { data, loading } = model;
  const branch = data
    ? data.detached ? `分离 HEAD · ${data.branch}` : data.branch
    : loading ? '正在读取…' : '分支不可用';
  return (
    <div className="new-session-branch">
      <span>当前分支</span>
      <button
        type="button"
        className="new-session-branch-trigger"
        aria-label={`当前分支：${branch}`}
        aria-haspopup="dialog"
        title={model.error || branch}
        onClick={() => setOpen(true)}
      >
        <GitBranch size={15} aria-hidden />
        <span>{branch}</span>
        <ChevronDown size={15} aria-hidden />
      </button>
      {open && <ProjectBranchDialog {...location} model={model} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function SessionBranchDialog({
  session,
  workspaceId,
  ...props
}: Omit<ProjectBranchLocation, 'projectPath'> & {
  session: Pick<Session, 'id' | 'cwd'>;
  workspaceId?: string;
  onClose: () => void;
}) {
  const route = `/api/sessions/${session.id}/git`;
  const model = useGitBranches(workspaceId ? workspaceUrl(route, workspaceId) : route);
  return <ProjectBranchDialog {...props} projectPath={session.cwd} model={model} />;
}

function ProjectBranchDialog({
  projectPath,
  workspaceName,
  activeSessions,
  model,
  onClose,
}: ProjectBranchLocation & {
  model: ReturnType<typeof useGitBranches>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const [selected, setSelected] = useState('');
  const data = model.data;
  const root = data?.root?.replaceAll('\\', '/').replace(/\/$/, '');
  const affected = root ? activeSessions?.filter((item) => {
    const path = item.cwd.replaceAll('\\', '/');
    return path === root || path.startsWith(`${root}/`);
  }) : undefined;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      element.close();
      if (opener.current?.getClientRects().length) opener.current.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    setSelected(data && !data.detached ? data.branch : '');
  }, [data?.branch, data?.detached]);
  const target = data?.branches.find((branch) => branch.name === selected);
  const busy = model.loading || model.switching;
  const canSwitch = target && !target.current && !target.worktree && !busy;
  return (
    <dialog
      ref={dialog}
      className="git-branch-dialog"
      aria-labelledby="git-branch-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!model.switching) onClose();
      }}
    >
      <header className="git-branch-header">
        <GitBranch size={20} />
        <div>
          <h2 id="git-branch-heading">切换 Git 分支</h2>
          <p title={data?.root || projectPath}>{workspaceName && `${workspaceName} · `}{data?.root || projectPath}</p>
        </div>
        <button
          className="icon-button"
          title="刷新 Git 分支"
          disabled={busy}
          onClick={() => void model.refresh()}
        >
          <RefreshCw size={16} className={model.loading ? 'spin' : ''} />
        </button>
        <button
          className="icon-button"
          title="关闭分支切换"
          disabled={model.switching}
          onClick={onClose}
        >
          <X size={19} />
        </button>
      </header>
      <div className="git-branch-body">
        {model.error ? (
          <div className="git-branch-error" role="alert">
            <p>{model.error}</p>
            <button className="secondary" disabled={busy} onClick={() => void model.refresh()}>
              重试
            </button>
          </div>
        ) : !data ? (
          <p className="git-branch-loading" role="status">
            <LoaderCircle size={16} className="spin" /> 正在读取项目分支…
          </p>
        ) : (
          <>
            <p className="git-branch-current">
              当前分支 <strong>{data.branch}</strong>
              {data.detached && <small>分离 HEAD</small>}
              {!data.head && <small>尚无提交</small>}
            </p>
            <label className="git-branch-select">
              <span>目标分支</span>
              <select
                aria-label="目标分支"
                value={selected}
                disabled={busy || !data.branches.length}
                onChange={(event) => setSelected(event.target.value)}
              >
                {!data.branches.some((branch) => branch.name === selected) && (
                  <option value="">选择本地分支</option>
                )}
                {data.branches.map((branch) => (
                  <option
                    key={branch.name}
                    value={branch.name}
                    disabled={!!branch.worktree && !branch.current}
                  >
                    {branch.name}
                    {branch.current ? '（当前）' : branch.worktree ? '（其他工作区使用中）' : ''}
                  </option>
                ))}
              </select>
            </label>
            {!data.branches.length && (
              <p className="muted">暂无可切换的本地分支，请先在项目中创建分支。</p>
            )}
            <p className="git-branch-hint">
              切换会作用于此项目目录，使用同一目录的其他会话也会受影响。未提交的改动若与目标分支冲突，Git
              会阻止切换。
            </p>
            {!!affected?.length && <p className="git-branch-hint" role="status">该目录下有已观测到的活跃会话：{affected.map((item) => item.title).join('、')}</p>}
          </>
        )}
        {model.switchError && (
          <p className="git-branch-error" role="alert">
            {model.switchError}
          </p>
        )}
      </div>
      <footer className="git-branch-footer">
        <button className="secondary" disabled={model.switching} onClick={onClose}>
          取消
        </button>
        <button
          className="primary"
          disabled={!canSwitch}
          onClick={async () => {
            if (await model.switchBranch(selected)) onClose();
          }}
        >
          {model.switching ? <LoaderCircle size={14} className="spin" /> : <GitBranch size={14} />}
          {model.switching ? '正在切换…' : '切换分支'}
        </button>
      </footer>
    </dialog>
  );
}
