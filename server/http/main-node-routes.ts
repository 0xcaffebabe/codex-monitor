import { randomUUID } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { MainNodeSettings, MainNodeTarget } from '../../src/control-types.js';
import type { WorkspaceAuth } from '../authorization.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { admin, fail } from './access.js';
import { installMainNodeExecutionRoute } from './main-node-execution-routes.js';

const selection = z.strictObject({
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  projectId: z.uuid(),
});
const catalog = z.object({
  available: z.literal(true),
  projects: z.array(z.object({ id: z.string(), name: z.string(), path: z.string().min(1) })),
});
const session = z.object({ session: z.object({ cwd: z.string() }) });
const sessionId = z.uuid();

function requestSignal(res: Response) {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  return controller.signal;
}

export function installMainNodeRoutes(
  app: Express,
  auth: WorkspaceAuth,
  gateway: Pick<WorkspaceGateway, 'list' | 'requestJson'>,
) {
  const db = auth.db;
  db.exec(`CREATE TABLE IF NOT EXISTS main_node_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
    project_name TEXT NOT NULL, project_path TEXT NOT NULL, revision TEXT NOT NULL
  )`);
  const read = db.prepare(`SELECT workspace_id AS workspaceId, project_id AS projectId,
    project_name AS projectName, project_path AS projectPath, revision
    FROM main_node_settings WHERE id=1`);
  const save = db.prepare(`INSERT INTO main_node_settings VALUES(1,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,
    project_id=excluded.project_id, project_name=excluded.project_name,
    project_path=excluded.project_path, revision=excluded.revision`);
  const remove = db.prepare('DELETE FROM main_node_settings WHERE id=1');
  const target = () => (read.get() as MainNodeTarget | undefined) ?? null;
  const settings = (): MainNodeSettings => {
    const saved = target();
    const workspace = saved && gateway.list(false).find(({ id }) => id === saved.workspaceId);
    return { target: saved, workspace: workspace ?? null };
  };
  const authorize = (req: Request) => {
    const identity = auth.authenticate(req.token!);
    return identity?.user.role === 'admin' ? identity : null;
  };
  const loadProject = async (
    req: Request,
    { workspaceId, projectId }: z.infer<typeof selection>,
    signal: AbortSignal,
  ) => {
    const response = await gateway.requestJson(
      workspaceId,
      () => authorize(req),
      'GET',
      '/api/control',
      undefined,
      signal,
    );
    const data = catalog.safeParse(response.body);
    if (response.status !== 200) return { status: response.status };
    if (!data.success) return { status: 503 };
    const project = data.data.projects.find(
      ({ id, path }) => id === projectId && path.length <= 1000,
    );
    return project ? { status: 200, project } : { status: 409 };
  };

  app.get('/api/main-node', (_req, res) => res.json(settings()));
  installMainNodeExecutionRoute(app, auth, gateway, target);
  app.put('/api/main-node', admin, async (req, res) => {
    const input = selection.safeParse(req.body);
    if (!input.success) return fail(res, 400, '请选择有效的工作空间与项目。');
    const signal = requestSignal(res);
    const selected = await loadProject(req, input.data, signal);
    if (signal.aborted) return;
    const identity = authorize(req);
    if (!identity) return fail(res, 401, '登录已过期，请重新登录');
    if (!selected.project)
      return fail(res, selected.status, '无法确认所选项目，请检查工作空间连接并重新选择。');
    const { workspaceId, projectId } = input.data;
    const { name, path } = selected.project;
    const previous = target();
    if (
      previous?.workspaceId !== workspaceId ||
      previous.projectId !== projectId ||
      previous.projectName !== name ||
      previous.projectPath !== path
    ) {
      save.run(workspaceId, projectId, name, path, randomUUID());
      auth.log('main_node_settings_saved', identity.user.username, req.ip ?? '');
    }
    res.json(settings());
  });
  app.delete('/api/main-node', admin, (req, res) => {
    if (remove.run().changes)
      auth.log('main_node_settings_removed', req.identity!.user.username, req.ip ?? '');
    res.json(settings());
  });

  // Resolve writes against the current setting before handing off to the existing Client control API.
  const submit = async (req: Request, res: Response) => {
    const reject = (status: number, error: string) =>
      res.status(status).json({ state: 'failed', error });
    const changed = () => reject(409, 'Main Node 配置已变更，请返回任务台确认新目标。');
    const saved = target();
    if (!saved || saved.revision !== req.params.revision) return changed();
    const id = req.params.id;
    if (id !== undefined && !sessionId.safeParse(id).success) return reject(400, '会话 ID 无效。');
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
      return reject(400, '消息参数无效。');
    const signal = requestSignal(res);
    const { workspaceId, projectId, projectPath } = saved;
    const project = await loadProject(req, saved, signal);
    if (signal.aborted) return;
    if (!project.project || project.project.path !== projectPath)
      return reject(
        project.status === 200 ? 409 : project.status,
        'Main Node 项目暂不可用，请检查设置。',
      );
    if (id) {
      const detail = await gateway.requestJson(
        workspaceId,
        () => authorize(req),
        'GET',
        `/api/sessions/${id}?limit=1`,
        undefined,
        signal,
      );
      if (signal.aborted) return;
      const found = session.safeParse(detail.body);
      if (detail.status !== 200 || !found.success || found.data.session.cwd !== projectPath)
        return reject(
          detail.status === 200 || detail.status === 202 ? 409 : detail.status,
          '无法确认会话属于 Main Node 项目。',
        );
    }
    if (target()?.revision !== saved.revision) return changed();
    const route = id ? `/api/sessions/${id}/messages` : '/api/sessions';
    const body = id ? req.body : { ...req.body, projectId };
    const response = await gateway.requestJson(
      workspaceId,
      () => authorize(req),
      'POST',
      route,
      body,
      signal,
    );
    if (!signal.aborted) res.status(response.status).json(response.body);
  };
  app.post('/api/main-node/:revision/sessions', admin, submit);
  app.post('/api/main-node/:revision/sessions/:id/messages', admin, submit);
}
