import { Ellipsis, LogOut, Settings2 } from 'lucide-react';
import { Popover } from '../../shared/ui/Popover';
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
}: {
  user: User;
  workspaceId: string;
  model: WorkspacesModel;
  action?: WorkspaceAction;
  setAction: (action?: WorkspaceAction) => void;
  mobile?: { onSettings: () => void; onLogout: () => void };
}) {
  const { groups } = useAttention(model.workspaces, user.id, action === 'new');
  const admin = user.role === 'admin';
  const actions = (close?: () => void) => (
    <WorkspaceActions
      admin={admin}
      hasWorkspaces={groups.length > 0}
      showCreate={!mobile || !workspaceId}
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
  return (
    <>
      <div className="main-node-actions" role="group" aria-label="全局快捷操作">
        {mobile ? (
          <Popover
            label="任务台操作"
            displayLabel=""
            placement="below"
            className="main-node-mobile-menu"
            icon={<Ellipsis size={20} aria-hidden="true" />}
          >
            {(close) => (
              <div className="session-action-options">
                {actions(close)}
                {admin && (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    onClick={() => {
                      close();
                      mobile.onSettings();
                    }}
                  >
                    <Settings2 size={16} aria-hidden="true" /> 系统设置
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    close();
                    mobile.onLogout();
                  }}
                >
                  <LogOut size={16} aria-hidden="true" /> 退出登录
                </button>
              </div>
            )}
          </Popover>
        ) : (
          actions()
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
