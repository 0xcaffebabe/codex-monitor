import { RefreshCw } from 'lucide-react';
import { useId } from 'react';
import { PromptFormFields } from './PromptForm';
import { usePromptForm, type PromptFormProps } from './usePromptForm';
import { NewSessionProps, useNewSession } from './useNewSession';
import { NewSessionPicker } from './NewSessionPicker';
import { ModelSettings } from './ModelSettings';
import { writeNewSessionPreference } from './new-session-preferences';
import type { SessionPermissionMode } from '../../approval-types';
import type { AttentionSession } from '../../attention-types';
import { GitBranchSelector } from '../git/GitBranchSelector';
import { workspaceUrl } from '../../workspace-scope';

export function NewSessionComposer(props: NewSessionProps & {
  activeSessions?: AttentionSession[];
  draftKey?: string;
}) {
  const { user, workspaceId, workspaces, onWorkspaceChange, onCreated } = props;
  const workspace = workspaces.find((item) => item.id === workspaceId);
  const online = !!workspace?.online;
  const permissionHintId = useId();
  const {
    projects,
    selected,
    selectProject,
    error,
    loading,
    setRefresh,
    modelSettings,
    creationPermissions,
    desktopCreation,
    permissionMode,
    setPermissionMode,
  } = useNewSession(props);
  const project = projects.find((item) => item.id === selected);
  const macDesktop = workspace?.platform === 'darwin' ? desktopCreation : undefined;
  const refresh = () => setRefresh((value) => value + 1);
  const formProps: PromptFormProps = {
    storageKey: props.draftKey ?? `codex-monitor.draft.${user.id}.new`,
    workspaceId,
    submitOnEnter: true,
    allowAttachments: true,
    projectFilesUrl: selected
      ? workspaceUrl(`/api/control/projects/${selected}/files`, workspaceId)
      : undefined,
    allowGoal: true,
    allowDesktopChannel: workspace?.platform === 'darwin' ? !!macDesktop?.available : undefined,
    desktopChannelInSettings: false,
    url: '/api/sessions',
    extra: (draft) => ({
      projectId: selected,
      ...modelSettings.overrides,
      ...(creationPermissions && !draft.desktopChannel ? { permissionMode } : {}),
    }),
    enabled: online && !loading && !!selected && !error,
    label: '创建并发送',
    onAccepted: (receipt) => {
      if (receipt.threadId) onCreated(receipt.threadId);
    },
  };
  const form = usePromptForm(formProps);
  return (
    <>
      <NewSessionPicker
        workspaceId={workspaceId}
        workspaces={workspaces}
        onWorkspaceChange={(id) => {
          writeNewSessionPreference(id, 'workspace', user.id);
          onWorkspaceChange(id);
        }}
        online={online}
        projects={projects}
        selected={selected}
        onProjectChange={selectProject}
        loading={loading}
        error={error}
        onRetry={refresh}
      />
      <div className="message-composer new-session-composer" aria-label="编写新会话">
        <div className="composer-heading">
          <strong>首条消息</strong>
          <button type="button" className="icon-button" title="刷新发送状态" onClick={refresh}>
            <RefreshCw size={13} />
          </button>
        </div>
        {macDesktop && (
          <label className="composer-desktop-channel new-session-desktop-channel">
            <input
              type="checkbox"
              aria-label="桌面通道"
              checked={form.desktopChannel}
              disabled={
                loading || !online || form.busy || !!form.draft.requestId ||
                (!macDesktop.available && !form.desktopChannel)
              }
              onChange={(event) => form.setDesktopChannel(event.target.checked)}
            />
            <span>
              <strong>桌面通道</strong>
              <small>{macDesktop.reason || '由 Codex 桌面端新建，沿用桌面端权限。'}</small>
            </span>
          </label>
        )}
        {creationPermissions && !form.desktopChannel && (
          <label className="prompt-label new-session-permission">
            <span>会话权限</span>
            <select
              aria-label="新会话权限"
              aria-describedby={permissionHintId}
              value={permissionMode}
              disabled={loading || !online}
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
        {online && project && (
          <GitBranchSelector
            key={project.id}
            projectId={project.id}
            workspaceId={workspaceId}
            projectPath={project.path}
            workspaceName={workspace.name}
            activeSessions={props.activeSessions}
          />
        )}
        <PromptFormFields
          {...formProps}
          form={form}
          attachmentControls={
            <ModelSettings compact settings={modelSettings} prefix="新会话" onRetry={refresh} />
          }
        />
      </div>
    </>
  );
}
