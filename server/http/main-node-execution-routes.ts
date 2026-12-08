import type { Express } from 'express';
import { z } from 'zod';
import {
  MAIN_NODE_EXECUTION_PAGE_SIZE,
  type MainNodeExecution,
  type MainNodeExecutionLink,
  type MainNodeExecutions,
  type MainNodeTarget,
} from '../../src/control-types.js';
import type { SessionStatus } from '../../src/types.js';
import type { WorkspaceAuth } from '../authorization.js';
import type { CodexSource } from '../source.js';
import { validId } from '../source/session.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { OperationError, sendOperation } from './operation.js';

const offset = z.coerce.number().int().min(0).max(4096).default(0);
const paging = z.strictObject({ offset });
const sourceQuery = paging.extend({ project: z.string().min(1).max(1000) });
const link = z.strictObject({
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  sessionId: z.uuid(),
  originTurnId: z.string().min(1).max(150),
  dispatchedAt: z.number().int().min(0).max(8.64e15),
  dispatchCount: z.number().int().positive().max(4096),
});
const sourcePage = z.strictObject({
  page: z
    .strictObject({
      links: z.array(link).max(MAIN_NODE_EXECUTION_PAGE_SIZE),
      hasMore: z.boolean(),
      limited: z.boolean(),
    })
    .nullable(),
});
const sessionStatus = z.enum([
  'running',
  'waiting',
  'completed',
  'interrupted',
  'failed',
  'idle',
  'stale',
]) satisfies z.ZodType<SessionStatus>;
const targetSummary = z.strictObject({
  target: z
    .strictObject({
      title: z.string().max(500),
      project: z.string().max(1000),
      status: sessionStatus,
    })
    .nullable(),
});

export function installWorkspaceExecutionRoutes(
  app: Express,
  source: Pick<CodexSource, 'get' | 'mainNodeExecutions'>,
) {
  app.get(
    '/api/sessions/:id/main-node-executions',
    sendOperation(async (req) => {
      const id = String(req.params.id);
      const query = sourceQuery.safeParse(req.query);
      if (!validId(id) || !query.success) throw new OperationError('执行记录查询参数无效。', 400);
      const page = await source.mainNodeExecutions(id, query.data.project, query.data.offset);
      if (page === undefined) throw new OperationError('此会话不属于当前 Main Node 项目。', 403);
      return { page };
    }),
  );
  app.get(
    '/api/sessions/:id/main-node-execution-target',
    sendOperation(async (req) => {
      const id = String(req.params.id);
      if (!validId(id)) throw new OperationError('会话 ID 无效。', 400);
      const session = await source.get(id);
      return {
        target: session
          ? {
              title: session.title.slice(0, 500),
              project: session.project.slice(0, 1000),
              status: session.status,
            }
          : null,
      };
    }),
  );
}

type ExecutionGateway = Pick<WorkspaceGateway, 'list' | 'requestJson'>;
type Grant = Parameters<ExecutionGateway['requestJson']>[1];
type Workspace = ReturnType<ExecutionGateway['list']>[number];

async function executionTarget(
  gateway: ExecutionGateway,
  authorize: Grant,
  entry: MainNodeExecutionLink,
  workspace: Workspace | undefined,
  signal: AbortSignal,
): Promise<MainNodeExecution['target']> {
  if (!workspace) return { state: 'missing-workspace' };
  if (!workspace.online) return { state: 'offline' };
  try {
    const response = await gateway.requestJson(
      entry.workspaceId,
      authorize,
      'GET',
      `/api/sessions/${entry.sessionId}/main-node-execution-target`,
      undefined,
      signal,
    );
    if (response.status === 404) return { state: 'upgrade' };
    if (
      response.status === 503 &&
      !gateway.list(false).find(({ id }) => id === entry.workspaceId)?.online
    )
      return { state: 'offline' };
    const data = targetSummary.safeParse(response.body);
    if (response.status !== 200 || !data.success) return { state: 'unavailable' };
    return data.data.target
      ? { state: 'available', session: data.data.target }
      : { state: 'missing-session' };
  } catch (error) {
    if (!signal.aborted) throw error;
    return { state: 'unavailable' };
  }
}

export function installMainNodeExecutionRoute(
  app: Express,
  auth: Pick<WorkspaceAuth, 'authenticate'>,
  gateway: ExecutionGateway,
  target: () => MainNodeTarget | null,
) {
  app.get(
    '/api/main-node/:revision/sessions/:id/executions',
    sendOperation(async (req, signal): Promise<MainNodeExecutions> => {
      const id = String(req.params.id);
      const query = paging.safeParse(req.query);
      if (!validId(id) || !query.success) throw new OperationError('执行记录查询参数无效。', 400);
      const saved = target();
      const changed = () => new OperationError('Main Node 配置已变更，请返回任务台。', 409);
      if (!saved || saved.revision !== req.params.revision) throw changed();
      const authorize = () => auth.authenticate(req.token!);
      const confirm = () => {
        signal.throwIfAborted();
        if (!authorize()) throw new OperationError('登录已过期，请重新登录', 401);
        if (target()?.revision !== saved.revision) throw changed();
      };
      const sourceWorkspace = () => gateway.list(false).find(({ id }) => id === saved.workspaceId);
      const workspace = sourceWorkspace();
      if (!workspace) return { state: 'source-unavailable' };
      if (!workspace.online) return { state: 'source-offline' };
      const search = new URLSearchParams({
        project: saved.projectPath,
        offset: String(query.data.offset),
      });
      const response = await gateway.requestJson(
        saved.workspaceId,
        authorize,
        'GET',
        `/api/sessions/${id}/main-node-executions?${search}`,
        undefined,
        signal,
      );
      confirm();
      if (response.status === 403)
        throw new OperationError('此会话不属于当前 Main Node 项目。', 403);
      if (!sourceWorkspace()?.online) return { state: 'source-offline' };
      if (response.status === 404) return { state: 'source-upgrade' };
      const parsed = sourcePage.safeParse(response.body);
      if (response.status !== 200 || !parsed.success || !parsed.data.page)
        return { state: 'source-unavailable' };
      const { links, hasMore, limited } = parsed.data.page;
      const workspaces = new Map(gateway.list(false).map((item) => [item.id, item]));
      const targetSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const records = await Promise.all(
        links.map(async (entry) => {
          const workspace = workspaces.get(entry.workspaceId);
          return {
            ...entry,
            workspaceName: workspace?.name ?? null,
            target: await executionTarget(gateway, authorize, entry, workspace, targetSignal),
          };
        }),
      );
      confirm();
      return { state: 'available', records, hasMore, limited };
    }),
  );
}
