import { useState } from 'react';
import type { User } from '../../types';
import { openWorkspaceSession } from '../../workspace-scope';
import { useAttention } from '../attention/useAttention';
import {
  WorkspaceActions,
  WorkspaceActionDialogs,
  type WorkspaceAction,
} from '../workspace/WorkspaceActions';
import { ClientManager } from '../workspaces/ClientManager';
import { useWorkspaces } from '../workspaces/useWorkspaces';

export function MainNodeShortcuts({ user, workspaceId }: { user: User; workspaceId: string }) {
  const [action, setAction] = useState<WorkspaceAction>();
  const model = useWorkspaces(user.id, { syncSelection: false });
  const { groups } = useAttention(model.workspaces, user.id, action === 'new');
  return (
    <>
      <div className="main-node-actions" role="group" aria-label="全局快捷操作">
        <WorkspaceActions
          admin={user.role === 'admin'}
          hasWorkspaces={groups.length > 0}
          onManageWorkspaces={() => model.setManaging(true)}
          onOpen={setAction}
        />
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
