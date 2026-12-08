import { Ellipsis, History, LogOut, Settings2 } from 'lucide-react';
import { Popover } from '../../shared/ui/Popover';
import { useMediaQuery } from '../../shared/useMediaQuery';
import type { User } from '../../types';
import { openWorkspaceSession } from '../../workspace-scope';
import { useAttention } from '../attention/useAttention';
import {
  WorkspaceActions,
  WorkspaceActionDialogs,
  type WorkspaceAction,
} from '../workspace/WorkspaceActions';
import { ClientManager } from '../workspaces/ClientManager';
import type { WorkspacesModel } from '../workspaces/useWorkspaces';

export function MainNodeShortcuts({
  user,
  workspaceId,
  model,
  action,
  setAction,
  mobile,
  onSettings,
  onLogout,
}: {
  user: User;
  workspaceId: string;
  model: WorkspacesModel;
  action?: WorkspaceAction;
  setAction: (action?: WorkspaceAction) => void;
  mobile: boolean;
  onSettings: () => void;
  onLogout: () => void;
}) {
  const { groups } = useAttention(model.workspaces, user.id, action === 'new');
  const compact = useMediaQuery('(max-width: 1100px)');
  const admin = user.role === 'admin';
  const actions = (close?: () => void, showHistory = true) => (
    <WorkspaceActions
      admin={admin}
      hasWorkspaces={groups.length > 0}
      showCreate={!workspaceId}
      showHistory={showHistory}
      onManageWorkspaces={() => {
        close?.();
        model.setManaging(true);
      }}
      onOpen={(next) => {
        close?.();
        setAction(next);
      }}
    />
  );
  const accountActions = (close?: () => void) => (
    <>
      {admin && (
        <button
          type="button"
          className={close ? undefined : 'secondary'}
          aria-haspopup="dialog"
          onClick={() => {
            close?.();
            onSettings();
          }}
        >
          <Settings2 size={16} aria-hidden="true" /> 系统设置
        </button>
      )}
      <button
        type="button"
        className={close ? undefined : 'secondary'}
        onClick={() => {
          close?.();
          onLogout();
        }}
      >
        {close && <LogOut size={16} aria-hidden="true" />} 退出登录
      </button>
    </>
  );
  return (
    <>
      <div className="main-node-actions" role="group" aria-label="全局快捷操作">
        {!mobile && actions(undefined, !compact)}
        {compact ? (
          <Popover
            label="任务台操作"
            displayLabel=""
            placement="below"
            className="main-node-actions-menu"
            icon={<Ellipsis size={20} aria-hidden="true" />}
          >
            {(close) => (
              <div className="session-action-options">
                {mobile
                  ? actions(close)
                  : admin && (
                      <button
                        type="button"
                        aria-haspopup="dialog"
                        onClick={() => {
                          close();
                          setAction('history');
                        }}
                      >
                        <History size={16} aria-hidden="true" /> 继续历史会话
                      </button>
                    )}
                {accountActions(close)}
              </div>
            )}
          </Popover>
        ) : (
          accountActions()
        )}
      </div>
      {model.managing && <ClientManager model={model} />}
      <WorkspaceActionDialogs
        action={action}
        user={user}
        groups={groups}
        workspaceId={workspaceId}
        onClose={() => setAction(undefined)}
        onOpenSession={openWorkspaceSession}
        onCreated={(workspace, sessionId, foreground) => {
          if (foreground) openWorkspaceSession(workspace.id, sessionId);
        }}
        onContinue={(workspace, session) => openWorkspaceSession(workspace.id, session.id)}
      />
    </>
  );
}
