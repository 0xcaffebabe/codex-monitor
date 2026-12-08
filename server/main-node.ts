import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { MainNodeSettings, MainNodeTarget } from '../src/control-types.js';
import type { ManagedWorkspace } from '../src/workspaces.js';

const catalog = z.object({
  available: z.literal(true),
  projects: z.array(z.object({ id: z.string(), name: z.string(), path: z.string().min(1) })),
});

export function selectMainNodeProject(
  { status, body }: { status: number; body: unknown },
  projectId: string,
) {
  if (status !== 200) return { status };
  const data = catalog.safeParse(body);
  if (!data.success) return { status: 503 };
  const project = data.data.projects.find(
    ({ id, path }) => id === projectId && path.length <= 1000,
  );
  return project ? { status: 200, project } : { status: 409 };
}

export class MainNodeStore {
  private read;
  private write;
  private remove;

  constructor(db: DatabaseSync, private workspaces: () => ManagedWorkspace[]) {
    db.exec(`CREATE TABLE IF NOT EXISTS main_node_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
      project_name TEXT NOT NULL, project_path TEXT NOT NULL, revision TEXT NOT NULL
    )`);
    this.read = db.prepare(`SELECT workspace_id AS workspaceId, project_id AS projectId,
      project_name AS projectName, project_path AS projectPath, revision
      FROM main_node_settings WHERE id=1`);
    this.write = db.prepare(`INSERT INTO main_node_settings VALUES(1,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,
      project_id=excluded.project_id, project_name=excluded.project_name,
      project_path=excluded.project_path, revision=excluded.revision`);
    this.remove = db.prepare('DELETE FROM main_node_settings WHERE id=1');
  }

  target() {
    return (this.read.get() as MainNodeTarget | undefined) ?? null;
  }

  settings(): MainNodeSettings {
    const target = this.target();
    const workspace = target && this.workspaces().find(({ id }) => id === target.workspaceId);
    return { target, workspace: workspace ?? null };
  }

  save({ workspaceId, projectId, projectName, projectPath }: Omit<MainNodeTarget, 'revision'>) {
    const previous = this.target();
    if (previous?.workspaceId === workspaceId && previous.projectId === projectId &&
        previous.projectName === projectName && previous.projectPath === projectPath) return false;
    this.write.run(workspaceId, projectId, projectName, projectPath, randomUUID());
    return true;
  }

  clear() {
    return !!this.remove.run().changes;
  }
}
