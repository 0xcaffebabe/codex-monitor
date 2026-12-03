import type { AttentionRequest, AttentionSession, AttentionWorkspace } from '../../attention-types';
import type { ManagedWorkspace } from '../../workspaces';

export type RunningTask = {
  workspace: ManagedWorkspace;
  session: Pick<AttentionSession, 'id' | 'updatedAt'> &
    Partial<Pick<AttentionSession, 'title' | 'project' | 'status'>>;
};

export type OverviewTask = RunningTask & {
  approval?: true;
  questions?: AttentionRequest[];
};

export const taskKey = ({ workspace, session }: RunningTask) =>
  JSON.stringify([workspace.id, session.id]);

export function runningTasks(groups: AttentionWorkspace[]): RunningTask[] {
  return groups
    .flatMap(({ workspace, snapshot, fresh }) => {
      if (!fresh || !snapshot) return [];
      const pending = new Set([
        ...snapshot.approvals.requests.map((request) => request.threadId),
        ...(snapshot.questions ?? []).map((request) => request.session.id),
      ]);
      return snapshot.running
        .filter((session) => !pending.has(session.id))
        .map((session) => ({ workspace, session }));
    })
    .sort((left, right) => right.session.updatedAt - left.session.updatedAt);
}

export function overviewTasks(groups: AttentionWorkspace[]) {
  const active = new Map<string, OverviewTask>(
    runningTasks(groups).map((task) => [taskKey(task), task]),
  );
  const update = (
    workspace: ManagedWorkspace,
    session: AttentionSession,
    decorate: (task: OverviewTask) => void,
  ) => {
    const key = taskKey({ workspace, session });
    const task = active.get(key) ?? { workspace, session };
    decorate(task);
    active.set(key, task);
  };
  for (const { workspace, snapshot, fresh } of groups) {
    if (!fresh || !snapshot) continue;
    for (const { session } of snapshot.approvals.requests) {
      update(workspace, session, (task) => { task.approval = true; });
    }
    for (const question of snapshot.questions ?? []) {
      update(workspace, question.session, (task) => { (task.questions ??= []).push(question); });
    }
  }
  return [...active.values()];
}
