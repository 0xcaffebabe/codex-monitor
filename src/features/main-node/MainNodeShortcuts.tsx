import { Ellipsis, History, Menu, Settings2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Popover } from '../../shared/ui/Popover';
import { useMediaQuery } from '../../shared/useMediaQuery';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { openWorkspaceSession } from '../../workspace-scope';
import { useAttention } from '../attention/useAttention';
import {
  WorkspaceActions,
  WorkspaceActionDialogs,
  type WorkspaceAction,
} from '../workspace/WorkspaceActions';
import { useWorkspaceRunningSessions } from '../workspace/useSessionList';
import type { WorkspaceSession } from '../workspace/session-list-model';
import { ClientManager } from '../workspaces/ClientManager';
import type { WorkspacesModel } from '../workspaces/useWorkspaces';

export function MainNodeShortcuts({
  admin,
  hasWorkspaces,
  hasTarget,
  mobile,
  inOverview = false,
  overviewMenu,
  detailLabel,
  onManageWorkspaces,
  onAction,
  onSettings,
}: {
  admin: boolean;
  hasWorkspaces: boolean;
  hasTarget: boolean;
  mobile: boolean;
  inOverview?: boolean;
  overviewMenu?: (close: () => void) => ReactNode;
  detailLabel?: string;
  onManageWorkspaces: () => void;
  onAction: (action: WorkspaceAction) => void;
  onSettings: () => void;
}) {
  const compact = useMediaQuery('(max-width: 1100px)');
  const showActionsInMenu = mobile || inOverview;
  const actions = (close?: () => void, showHistory = true) => (
    <WorkspaceActions
      admin={admin}
      hasWorkspaces={hasWorkspaces}
      showCreate={!hasTarget}
      showHistory={showHistory}
      onManageWorkspaces={() => {
        close?.();
        onManageWorkspaces();
      }}
      onOpen={(next) => {
        close?.();
        onAction(next);
      }}
    />
  );
  const settings = (close?: () => void) => (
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
  );

  const menu = (
    <Popover
      label="任务台操作"
      displayLabel=""
      placement="below"
      className="main-node-actions-menu"
      icon={detailLabel ? <Menu size={21} aria-hidden="true" /> : <Ellipsis size={20} aria-hidden="true" />}
    >
      {(close) => (
        <div className="session-action-options">
          {overviewMenu?.(close)}
          {showActionsInMenu
            ? actions(close)
            : admin && (
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => {
                    close();
                    onAction('history');
                  }}
                >
                  <History size={16} aria-hidden="true" /> 继续历史会话
                </button>
              )}
          {settings(close)}
        </div>
      )}
    </Popover>
  );

  if (detailLabel) {
    return (
      <header className="topbar main-node-detail-topbar" aria-label="Main Node 会话快捷操作">
        <div className="mobile-topbar-actions" role="group" aria-label="全局快捷操作">{menu}</div>
        <span className="main-node-detail-location" title={detailLabel}>{detailLabel}</span>
        <strong>Main Node</strong>
      </header>
    );
  }
  return (
    <div className="main-node-actions" role="group" aria-label="全局快捷操作">
      {!showActionsInMenu && actions(undefined, !compact)}
      {showActionsInMenu || compact ? menu : settings()}
    </div>
  );
}

export function MainNodeShortcutDialogs({
  user,
  workspaceId,
  model,
  action,
  onClose,
  onContinue,
}: {
  user: User;
  workspaceId: string;
  model: WorkspacesModel;
  action?: WorkspaceAction;
  onClose: () => void;
  onContinue: (workspace: ManagedWorkspace, session: WorkspaceSession) => void;
}) {
  const { groups } = useAttention(model.workspaces, user.id, action === 'new');
  const running = useWorkspaceRunningSessions(model.workspaces, { enabled: model.managing, pageSize: 1 });
  return (
    <>
      {model.managing && <ClientManager model={model} runningCounts={running.workspaceTotals} />}
      <WorkspaceActionDialogs
        action={action}
        user={user}
        groups={groups}
        workspaceId={workspaceId}
        onClose={onClose}
        onOpenSession={openWorkspaceSession}
        onCreated={(workspace, sessionId, foreground) => {
          if (foreground) openWorkspaceSession(workspace.id, sessionId);
        }}
        onContinue={onContinue}
      />
    </>
  );
}
