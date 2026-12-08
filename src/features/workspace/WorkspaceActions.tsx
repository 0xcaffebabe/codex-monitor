import { Activity, Ellipsis, History, Monitor, SquarePen } from 'lucide-react';
import type { AttentionWorkspace } from '../../attention-types';
import { Popover } from '../../shared/ui/Popover';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import { UsageDialog } from '../usage/UsageDialog';
import { OverviewNewSession } from './OverviewNewSession';
import { SessionPickerDialog } from './SessionPickerDialog';
import type { WorkspaceSession } from './session-list-model';

export type WorkspaceAction = 'usage' | 'history' | 'new';

export function WorkspaceActions({
  admin,
  hasWorkspaces,
  inOverview,
  showCreate = true,
  showHistory = true,
  onManageWorkspaces,
  onOpen,
}: {
  admin: boolean;
  hasWorkspaces: boolean;
  inOverview?: boolean;
  showCreate?: boolean;
  showHistory?: boolean;
  onManageWorkspaces?: () => void;
  onOpen: (action: WorkspaceAction) => void;
}) {
  const moreActions = (close?: () => void) => (
    <>
      <button
        type="button"
        className={close ? undefined : 'secondary'}
        aria-haspopup="dialog"
        disabled={!hasWorkspaces}
        onClick={() => {
          close?.();
          onOpen('usage');
        }}
      >
        <Activity size={16} aria-hidden="true" />
        用量统计
      </button>
      {admin && showHistory && (
        <button
          type="button"
          className={close ? undefined : 'secondary'}
          aria-haspopup="dialog"
          onClick={() => {
            close?.();
            onOpen('history');
          }}
        >
          <History size={16} aria-hidden="true" />
          继续历史会话
        </button>
      )}
    </>
  );
  return (
    <>
      {admin && onManageWorkspaces && (
        <button
          type="button"
          className="secondary"
          aria-label="工作空间"
          aria-haspopup="dialog"
          onClick={onManageWorkspaces}
        >
          <Monitor size={16} aria-hidden="true" />
          <span>工作空间</span>
        </button>
      )}
      {inOverview ? (
        <Popover
          label="更多全览操作"
          displayLabel=""
          placement="below"
          className="running-overview-more"
          icon={<Ellipsis size={17} aria-hidden="true" />}
        >
          {(close) => <div className="session-action-options">{moreActions(close)}</div>}
        </Popover>
      ) : (
        moreActions()
      )}
      {admin && showCreate && (
        <button
          type="button"
          className="primary"
          aria-label="新建会话"
          aria-haspopup="dialog"
          onClick={() => onOpen('new')}
        >
          <SquarePen size={16} aria-hidden="true" />
          <span>新建会话</span>
        </button>
      )}
    </>
  );
}

export function WorkspaceActionDialogs({
  action,
  user,
  groups,
  workspaceId,
  historyContainer,
  onClose,
  onOpenSession,
  onCreated,
  onContinue,
}: {
  action?: WorkspaceAction;
  user: User;
  groups: AttentionWorkspace[];
  workspaceId: string;
  historyContainer?: HTMLElement;
  onClose: () => void;
  onOpenSession: (workspaceId: string, sessionId: string) => void;
  onCreated: (workspace: ManagedWorkspace, sessionId: string, foreground: boolean) => void;
  onContinue: (workspace: ManagedWorkspace, session: WorkspaceSession) => void;
}) {
  const admin = user.role === 'admin';
  if (action === 'usage' && groups.length) {
    return (
      <UsageDialog
        workspaceId={workspaceId}
        workspaces={groups.map(({ workspace }) => workspace)}
        showSub2Api={admin}
        onClose={onClose}
        onSession={(targetWorkspaceId, sessionId) => {
          onClose();
          onOpenSession(targetWorkspaceId, sessionId);
        }}
      />
    );
  }
  if (admin && action === 'new') {
    return (
      <OverviewNewSession
        user={user}
        workspaceId={workspaceId}
        groups={groups}
        onClose={onClose}
        onCreated={onCreated}
      />
    );
  }
  if (admin && action === 'history') {
    return (
      <SessionPickerDialog
        mode="history"
        workspaces={groups.map(({ workspace }) => workspace)}
        portalContainer={historyContainer}
        onSelect={(session) => {
          const workspace = groups.find(
            ({ workspace }) => workspace.id === session.workspaceId,
          )?.workspace;
          if (!workspace?.online) return;
          onClose();
          onContinue(workspace, session);
        }}
        onClose={onClose}
      />
    );
  }
  return null;
}
