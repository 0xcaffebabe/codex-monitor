import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { WorkspaceAuth } from '../authorization.js';
import { selectMainNodeProject, type MainNodeStore } from '../main-node.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { admin, fail } from './access.js';
import { installMainNodeExecutionRoute } from './main-node-execution-routes.js';
import type { MainNodeOverviewServices } from './main-node-overview.js';

const selection = z.strictObject({
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  projectId: z.uuid(),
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
  gateway: Pick<WorkspaceGateway, 'list' | 'requestJson' | 'overviewProgress'>,
  mainNode: MainNodeStore,
  overview: MainNodeOverviewServices,
) {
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
    return selectMainNodeProject(response, projectId);
  };

  app.get('/api/main-node', (_req, res) => res.json(mainNode.settings()));
  installMainNodeExecutionRoute(app, auth, gateway, () => mainNode.target(), overview);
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
    if (mainNode.save({ workspaceId, projectId, projectName: name, projectPath: path }))
      auth.log('main_node_settings_saved', identity.user.username, req.ip ?? '');
    res.json(mainNode.settings());
  });
  app.delete('/api/main-node', admin, (req, res) => {
    if (mainNode.clear())
      auth.log('main_node_settings_removed', req.identity!.user.username, req.ip ?? '');
    res.json(mainNode.settings());
  });

  // Resolve writes against the current setting before handing off to the existing Client control API.
  const submit = async (req: Request, res: Response) => {
    const reject = (status: number, error: string) =>
      res.status(status).json({ state: 'failed', error });
    const changed = () => reject(409, 'Main Node 配置已变更，请返回任务台确认新目标。');
    const saved = mainNode.target();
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
    if (mainNode.target()?.revision !== saved.revision) return changed();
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
