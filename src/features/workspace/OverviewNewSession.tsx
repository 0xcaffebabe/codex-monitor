import { SquarePen, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { User } from '../../types';
import type { ManagedWorkspace } from '../../workspaces';
import type { AttentionWorkspace } from '../../attention-types';
import { NewSessionComposer } from '../control/NewSessionComposer';
import { preferredNewSessionWorkspace } from '../control/new-session-preferences';

export function OverviewNewSession({
  user,
  workspaceId,
  groups,
  onClose,
  onCreated,
}: {
  user: User;
  workspaceId: string;
  groups: AttentionWorkspace[];
  onClose: () => void;
  onCreated: (workspace: ManagedWorkspace, sessionId: string, foreground: boolean) => void;
}) {
  const workspaces = groups.map(({ workspace }) => workspace);
  const [selectedId, setSelectedId] = useState(
    () => preferredNewSessionWorkspace(user.id, workspaces, workspaceId)?.id ?? workspaceId,
  );
  const selected = useRef(selectedId);
  const dialog = useRef<HTMLDialogElement>(null);
  const group = groups.find(({ workspace }) => workspace.id === selectedId);
  const snapshot = group?.fresh ? group.snapshot : undefined;
  return (
    <OverviewNewSessionDialog dialogRef={dialog} title="新建会话" onClose={onClose}>
      <NewSessionComposer
        key={selectedId}
        user={user}
        workspaceId={selectedId}
        workspaces={workspaces}
        draftKey={`codex-monitor.draft.${user.id}.overview-new`}
        activeSessions={snapshot && [...snapshot.running, ...snapshot.waiting]}
        onWorkspaceChange={(id) => {
          selected.current = id;
          setSelectedId(id);
        }}
        onCreated={(sessionId) => {
          if (!group) return;
          const foreground = !!dialog.current?.open && selected.current === selectedId;
          if (foreground) onClose();
          onCreated(group.workspace, sessionId, foreground);
        }}
      />
    </OverviewNewSessionDialog>
  );
}

export function OverviewNewSessionDialog({ dialogRef, title, fixed, onClose, children }: {
  dialogRef?: RefObject<HTMLDialogElement | null>;
  title: string;
  fixed?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const local = useRef<HTMLDialogElement>(null);
  const dialog = dialogRef ?? local;
  const heading = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, [dialog]);

  return (
    <dialog
      ref={dialog}
      className="overview-new-session"
      data-fixed-project={fixed || undefined}
      aria-labelledby={heading}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
    >
      <header className="overview-compose-header">
        <h2 id={heading}>
          <SquarePen size={16} aria-hidden="true" />
          {title}
        </h2>
        <button type="button" className="icon-button" aria-label={`关闭${title}`} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
  );
}
