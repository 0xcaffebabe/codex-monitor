import { RefreshCw } from 'lucide-react';
import { useId } from 'react';
import { PromptFormFields } from './PromptForm';
import { usePromptForm, type PromptFormProps } from './usePromptForm';
import { useNewSession, type NewSessionProps } from './useNewSession';
import { NewSessionPicker } from './NewSessionPicker';
import { MemoryTopicPicker } from './MemoryTopicPicker';
import { useProjectMemoryTopics } from './useProjectMemoryTopics';
import { ModelSettings } from './ModelSettings';
import { writeNewSessionPreference } from './new-session-preferences';
import type { SessionPermissionMode } from '../../approval-types';
import type { AttentionSession } from '../../attention-types';
import type { Project } from '../../control-types';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { GitBranchSelector } from '../git/GitBranchSelector';
import { workspaceUrl } from '../../workspace-scope';

type FixedProjectProps = Pick<NewSessionProps, 'workspaceId' | 'onCreated'> & {
  fixedProject: Pick<Project, 'id' | 'path'>;
  workspace: ManagedWorkspace | null;
  enabled: boolean;
  url: string;
  draftKey: string;
};

export type NewSessionOptions = ((Omit<NewSessionProps, 'user'> & { mainProject?: FixedProjectProps }) | FixedProjectProps) & {
  draftKey?: string;
};

export function NewSessionComposer(props: NewSessionOptions & {
  user: User;
  activeSessions?: AttentionSession[];
}) {
  const { user, workspaceId, onCreated } = props;
  const hasPicker = 'workspaces' in props;
  const main = hasPicker ? props.mainProject : undefined;
  const workspace = hasPicker
    ? props.workspaces.find((item) => item.id === workspaceId)
    : props.workspace;
  const online = !!workspace?.online;
  const permissionHintId = useId();
  const {
    projects,
    selected,
    selectProject,
    error,
    loading,
    refresh,
    setRefresh,
    modelSettings,
    creationPermissions,
    permissionMode,
    setPermissionMode,
  } = useNewSession({
    user,
    workspaceId,
    online,
    initialPath: hasPicker ? props.initialPath : undefined,
    fixedProjectId: hasPicker ? undefined : props.fixedProject.id,
    defaultProjectId: main?.fixedProject.id,
  });
  const fixed = hasPicker ? (main && (!selected || main.fixedProject.id === selected) ? main : undefined) : props;
  const available = online && (fixed?.enabled ?? true);
  const project = projects.find(
    (item) => item.id === selected && (!fixed || item.path === fixed.fixedProject.path),
  );
  const retry = () => setRefresh((value) => value + 1);
  const memory = useProjectMemoryTopics(
    fixed && available && project
      ? workspaceUrl(`/api/control/projects/${project.id}/memory-topics`, workspaceId)
      : undefined,
    refresh,
  );
  const formProps: PromptFormProps = {
    storageKey: props.draftKey ?? `codex-monitor.draft.${user.id}.new`,
    workspaceId,
    submitOnEnter: true,
    allowAttachments: true,
    projectFilesUrl: selected
      ? workspaceUrl(`/api/control/projects/${selected}/files`, workspaceId)
      : undefined,
    allowGoal: !fixed,
    attachmentControls: (
      <ModelSettings compact settings={modelSettings} prefix="新会话" onRetry={retry} />
    ),
    url: fixed?.url ?? '/api/sessions',
    extra: {
      projectId: selected,
      ...modelSettings.overrides,
      ...(creationPermissions ? { permissionMode } : {}),
      ...(memory.selected.length ? { memoryTopicIds: memory.selected.map(({ id }) => id) } : {}),
    },
    enabled: available && !loading && !!project && !error,
    label: '创建并发送',
    onAccepted: ({ threadId }) => {
      if (threadId) (fixed?.onCreated ?? onCreated)(threadId);
    },
  };
  const form = usePromptForm(formProps);
  return (
    <>
      {hasPicker && (
        <NewSessionPicker
          workspaceId={workspaceId}
          workspaces={props.workspaces}
          onWorkspaceChange={(id) => {
            writeNewSessionPreference(id, 'workspace', user.id);
            props.onWorkspaceChange(id);
          }}
          online={online}
          projects={projects}
          selected={selected}
          onProjectChange={selectProject}
          loading={loading}
          locked={form.busy || form.uploadBusy || !!form.draft.requestId}
          error={error}
          onRetry={retry}
        />
      )}
      <div className="message-composer new-session-composer" aria-label="编写新会话">
        <div className="composer-heading">
          <strong>首条消息</strong>
          <button type="button" className="icon-button" title="刷新发送状态" onClick={retry}>
            <RefreshCw size={13} />
          </button>
        </div>
        {hasPicker && online && !loading && !error && !!projects.length && !project && (
          <p className="control-error" role="alert">所选项目不可用，请重新选择项目。</p>
        )}
        {!hasPicker && online && error && (
          <p className="control-error" role="alert">
            {error}
          </p>
        )}
        {creationPermissions && (
          <label className="prompt-label new-session-permission">
            <span>会话权限</span>
            <select
              aria-label="新会话权限"
              aria-describedby={permissionHintId}
              value={permissionMode}
              disabled={loading || !available}
              onChange={(event) => setPermissionMode(event.target.value as SessionPermissionMode)}
            >
              <option value="inherit">沿用本机配置（默认）</option>
              <option value="read-only">只读 · 额外权限在网页确认</option>
              <option value="workspace-write">项目写入 · 联网时申请</option>
              <option value="workspace-write-network">项目写入并允许联网</option>
              <option value="danger-full-access">完全访问 · 不经逐次审批</option>
            </select>
            <span className="control-hint" id={permissionHintId}>
              {permissionMode === 'danger-full-access'
                ? '允许读写本机文件和联网，无需逐次审批。仅用于新会话。'
                : permissionMode === 'inherit'
                  ? '使用目标机器的 Codex 权限与审批设置。'
                  : '仅用于新会话。受限模式的额外权限需在会话中确认。'}
            </span>
          </label>
        )}
        {online && modelSettings.error && (
          <p className="control-hint" role="status">
            模型列表暂不可用，可使用默认设置创建。{modelSettings.error}
          </p>
        )}
        {available && project && (
          <GitBranchSelector
            key={project.id}
            projectId={project.id}
            workspaceId={workspaceId}
            projectPath={project.path}
            workspaceName={workspace?.name}
            activeSessions={props.activeSessions}
          />
        )}
        {memory.topics.length > 0 && (
          <MemoryTopicPicker
            {...memory}
            disabled={!formProps.enabled || form.busy || !!form.draft.requestId}
          />
        )}
        <PromptFormFields {...formProps} form={form} />
      </div>
    </>
  );
}
