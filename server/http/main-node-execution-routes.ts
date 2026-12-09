import type { Express, Request } from 'express';
import { z } from 'zod';
import {
  MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE,
  MAIN_NODE_EXECUTION_PAGE_SIZE,
  MAIN_NODE_EXECUTION_PREVIEW_LENGTH,
  mainNodeExecutionPreview,
  mainNodeSessionPresentation,
  type MainNodeExecution,
  type MainNodeExecutionActivity,
  type MainNodeExecutionCount,
  type MainNodeExecutionCounts,
  type MainNodeExecutionLink,
  type MainNodeExecutionProjects,
  type MainNodeExecutions,
  type MainNodeSession,
  type MainNodeTarget,
} from '../../src/control-types.js';
import type { Session, SessionStatus } from '../../src/types.js';
import type { WorkspaceAuth } from '../authorization.js';
import { ControlError } from '../control-error.js';
import type { CodexSource } from '../source.js';
import { validId } from '../source/session.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import type { installAttentionRoute } from './attention-route.js';
import { OperationError, sendOperation } from './operation.js';

const offset = z.coerce.number().int().min(0).max(4096).default(0);
const paging = z.strictObject({ offset });
const project = z.string().min(1).max(1000);
const sourceQuery = paging.extend({ project });
const validSessionId = z.string().refine(validId);
const idsQuery = z.strictObject({
  ids: z
    .string()
    .max(37 * MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE)
    .transform((ids) => ids.split(','))
    .pipe(z.array(validSessionId).min(1).max(MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE)),
});
const countQuery = idsQuery.extend({ includeActivity: z.literal('1').optional() });
const sourceCountQuery = idsQuery.extend({ project, includeTargets: z.literal('1').optional() });
const targetBatchQuery = idsQuery.extend({ includeProject: z.literal('1').optional() });
const countRoute = '/api/sessions/main-node/execution-counts';
const targetBatchRoute = '/api/sessions/main-node/execution-targets';
const workspaceId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const address = z.tuple([workspaceId, z.uuid()]);
type ExecutionAddress = z.infer<typeof address>;
const sourceCounts = z.strictObject({
  counts: z.record(
    validSessionId,
    z.strictObject({
      count: z.number().int().min(0).max(4096),
      limited: z.boolean(),
    }),
  ),
  targets: z.record(validSessionId, z.array(address).max(4096)).optional(),
});
const link = z.strictObject({
  workspaceId,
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

function sourcePagePath(id: string, project: string, offset: number) {
  const query = new URLSearchParams({ project, offset: String(offset) });
  return `/api/sessions/${id}/main-node-executions?${query}`;
}
const sessionStatus = z.enum([
  'running',
  'waiting',
  'completed',
  'interrupted',
  'failed',
  'idle',
  'stale',
]) satisfies z.ZodType<SessionStatus>;
const targetUpdatedAt = z.number().positive().max(8.64e15).optional().catch(undefined);
const targetActivity = z.strictObject({ status: sessionStatus, updatedAt: targetUpdatedAt });
const projectName = z.string().max(1000);
const latestActivity = z.strictObject({
  text: z.string().trim().min(1).max(2 * MAIN_NODE_EXECUTION_PREVIEW_LENGTH).transform(mainNodeExecutionPreview),
  occurredAt: z.number().positive().max(8.64e15),
}).optional().catch(undefined);
const targetContext = z.strictObject({
  usedTokens: z.number().nonnegative(),
  limitTokens: z.number().positive(),
  percent: z.number().nonnegative(),
  updatedAt: z.number().positive().max(8.64e15).nullable(),
}).optional().catch(undefined);
const targetInteraction = z.strictObject({
  approval: z.literal(true).optional(),
  questions: z.array(z.strictObject({
    text: z.string().min(1).max(600),
    options: z.array(z.string().max(150)).max(5),
  })).min(1).max(3).optional(),
}).optional().catch(undefined);
const targetSummary = z.strictObject({
  target: targetActivity.extend({
    title: z.string().max(500), project: projectName, latestActivity, context: targetContext,
    interaction: targetInteraction,
  }).nullable(),
});
const batchTarget = targetActivity.extend({ project: projectName.optional().catch(undefined) });
const targetBatch = z.strictObject({ targets: z.record(validSessionId, batchTarget) });
const listQuery = z.strictObject({
  q: z.string().max(200).optional(),
  project: project.optional(),
  status: z.enum(['running', 'all']).default('all'),
  archived: z.enum(['true', 'false', 'all']).default('false'),
  subagents: z.literal('false').optional(),
  pendingApprovals: z.literal('true').optional(),
  sort: z.enum(['recent', 'running']).default('running'),
  limit: z.coerce.number().int().min(1).max(100100).default(60),
});
const sourceList = z.object({
  total: z.number().int().nonnegative(),
  sessions: z.array(z.object({
    id: validSessionId,
    title: z.string(),
    cwd: z.string(),
    project: z.string(),
    createdAt: z.number().catch(0),
    updatedAt: z.number().min(0).max(8.64e15).catch(0),
    archived: z.boolean(),
    model: z.string(),
    tokens: z.number(),
    preview: z.string(),
    status: sessionStatus,
    statusSource: z.string(),
    parentId: z.string().optional(),
    latestTurn: z.string().optional(),
    hasPendingApproval: z.literal(true).optional(),
  }) satisfies z.ZodType<Session>).max(100),
});

export function installWorkspaceExecutionRoutes(
  app: Express,
  source: Pick<CodexSource, 'getMany' | 'mainNodeExecutions' | 'mainNodeExecutionBatch' | 'mainNodeExecutionTarget'>,
  readSessionInteraction: ReturnType<typeof installAttentionRoute>,
) {
  app.get(
    countRoute,
    sendOperation(async (req, signal) => {
      const query = sourceCountQuery.safeParse(req.query);
      if (!query.success) throw new OperationError('执行记录计数参数无效。', 400);
      return source.mainNodeExecutionBatch(
        query.data.ids, query.data.project, signal, query.data.includeTargets === '1',
      );
    }),
  );
  app.get(
    targetBatchRoute,
    sendOperation(async (req) => {
      const query = targetBatchQuery.safeParse(req.query);
      if (!query.success) throw new OperationError('执行会话查询参数无效。', 400);
      const sessions = await source.getMany(query.data.ids);
      return {
        targets: Object.fromEntries(sessions.map(({ id, status, updatedAt, project }) => [
          id, {
            status,
            updatedAt: targetUpdatedAt.parse(updatedAt),
            ...(query.data.includeProject && { project: project.slice(0, 1000) }),
          },
        ])),
      };
    }),
  );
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
    sendOperation(async (req, signal) => {
      const id = String(req.params.id);
      if (!validId(id)) throw new OperationError('会话 ID 无效。', 400);
      const summary = await source.mainNodeExecutionTarget(
        id, req.query.includeLatestActivity === '1', signal, req.query.includeContext === '1',
      );
      if (!summary) return { target: null };
      const { session, latestActivity, context } = summary;
      const interaction = req.query.includeInteraction === '1'
        ? await readSessionInteraction(req, session).catch((error: unknown) => {
            if (!(error instanceof ControlError)) throw error;
          })
        : undefined;
      return {
        target: {
          title: session.title.slice(0, 500),
          project: session.project.slice(0, 1000),
          status: session.status,
          // Older servers request the strict summary without the optional query fields.
          updatedAt: req.query.includeUpdatedAt === '1' ? targetUpdatedAt.parse(session.updatedAt) : undefined,
          latestActivity,
          context: context?.percent != null ? targetContext.parse({
            usedTokens: context.usedTokens,
            limitTokens: context.limitTokens,
            percent: context.percent,
            updatedAt: context.updatedAt,
          }) : undefined,
          interaction,
        },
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
  entry: Pick<MainNodeExecutionLink, 'workspaceId' | 'sessionId'>,
  workspace: Workspace | undefined,
  signal: AbortSignal,
  includeLatestActivity = false,
): Promise<MainNodeExecution['target']> {
  if (!workspace) return { state: 'missing-workspace' };
  if (!workspace.online) return { state: 'offline' };
  try {
    const query = new URLSearchParams({ includeUpdatedAt: '1' });
    if (includeLatestActivity) {
      query.set('includeLatestActivity', '1');
      query.set('includeContext', '1');
      if (authorize()?.user.role === 'admin') query.set('includeInteraction', '1');
    }
    const response = await gateway.requestJson(
      entry.workspaceId,
      authorize,
      'GET',
      `/api/sessions/${entry.sessionId}/main-node-execution-target?${query}`,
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
    if (!data.data.target) return { state: 'missing-session' };
    const { interaction, ...session } = data.data.target;
    return {
      state: 'available',
      session: query.has('includeInteraction') && authorize()?.user.role === 'admin'
        ? { ...session, interaction }
        : session,
    };
  } catch (error) {
    if (!signal.aborted) throw error;
    return { state: 'unavailable' };
  }
}

async function readExecutionActivities(
  gateway: ExecutionGateway,
  authorize: Grant,
  sourceId: string,
  links: Record<string, ExecutionAddress[]>,
  signal: AbortSignal,
  includeProjects: boolean,
) {
  const workspaces = new Map(gateway.list(false).map((item) => [item.id, item]));
  const targets = new Map<string, Set<string>>();
  for (const [parent, addresses] of Object.entries(links)) {
    for (const [workspaceId, sessionId] of addresses) {
      if ((!includeProjects && workspaceId === sourceId && sessionId === parent) ||
          !workspaces.get(workspaceId)?.online)
        continue;
      if (!targets.has(workspaceId)) targets.set(workspaceId, new Set());
      targets.get(workspaceId)!.add(sessionId);
    }
  }
  const resolved = new Map<string, z.infer<typeof batchTarget>>();
  const batches = [...targets].flatMap(([workspaceId, ids]) =>
    chunks([...ids]).map((ids) => ({ workspaceId, ids })),
  );
  for (const wave of chunks(batches, 8)) {
    if (signal.aborted) break;
    await Promise.all(wave.map(async ({ workspaceId, ids }) => {
      const query = new URLSearchParams({ ids: ids.join(',') });
      const read = () => gateway.requestJson(
        workspaceId, authorize, 'GET', `${targetBatchRoute}?${query}`, undefined, signal,
      );
      if (includeProjects) query.set('includeProject', '1');
      let response = await read();
      if (response.status === 400 && includeProjects) {
        // Older Clients validate the original query and can still supply activity.
        query.delete('includeProject');
        response = await read();
      }
      if (response.status === 404) {
        // A Client with the original summary can still report running without a timestamp.
        for (const sessionId of ids) {
          if (signal.aborted) break;
          const target = await executionTarget(
            gateway, authorize, { workspaceId, sessionId }, workspaces.get(workspaceId), signal,
          );
          if (target.state === 'available') resolved.set(`${workspaceId}:${sessionId}`, target.session);
          if (target.state === 'upgrade') break;
        }
      } else if (response.status === 200) {
        const parsed = targetBatch.safeParse(response.body);
        if (parsed.success) {
          for (const sessionId of ids) {
            const target = parsed.data.targets[sessionId];
            if (target) resolved.set(`${workspaceId}:${sessionId}`, target);
          }
        }
      }
    }).map((request) => request.catch((error) => {
      if (!signal.aborted) throw error;
    })));
  }
  const activities: Record<string, MainNodeExecutionActivity> = {};
  const projects: Record<string, MainNodeExecutionProjects> = {};
  for (const [parent, addresses] of Object.entries(links)) {
    let running = false;
    let updatedAt: number | undefined;
    const locations = new Set<string>();
    for (const [workspaceId, sessionId] of addresses) {
      const target = resolved.get(`${workspaceId}:${sessionId}`);
      if (!target) continue;
      const workspace = workspaces.get(workspaceId);
      if (includeProjects && workspace && target.project)
        locations.add(`${workspace.name} / ${target.project}`);
      if (workspaceId === sourceId && sessionId === parent) continue;
      running ||= target.status === 'running';
      if (target.updatedAt !== undefined) updatedAt = Math.max(updatedAt ?? 0, target.updatedAt);
    }
    if (running || updatedAt !== undefined) activities[parent] = { running, updatedAt };
    if (locations.size) projects[parent] = { locations: [...locations].slice(0, 3), total: locations.size };
  }
  return { activities, projects: includeProjects ? projects : undefined };
}

function chunks<T>(items: T[], size = MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE) {
  const result: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size)
    result.push(items.slice(offset, offset + size));
  return result;
}

export function installMainNodeExecutionRoute(
  app: Express,
  auth: Pick<WorkspaceAuth, 'authenticate'>,
  gateway: ExecutionGateway,
  target: () => MainNodeTarget | null,
) {
  function sourceForRevision(req: Request, signal: AbortSignal) {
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
    return { saved, authorize, confirm, sourceWorkspace };
  }

  async function readCounts(
    source: ReturnType<typeof sourceForRevision>,
    ids: string[],
    signal: AbortSignal,
    includeActivity: boolean,
    includeProjects = false,
  ): Promise<MainNodeExecutionCounts> {
    const { saved, authorize, confirm, sourceWorkspace } = source;
    const workspace = sourceWorkspace();
    if (!workspace) return { state: 'source-unavailable' };
    if (!workspace.online) return { state: 'source-offline' };
    let includeTargets = includeActivity;
    const counts: Record<string, MainNodeExecutionCount> = {};
    const targets: Record<string, ExecutionAddress[]> = {};

    const read = async (batch: string[]): Promise<MainNodeExecutionCounts['state']> => {
      const query = new URLSearchParams({ project: saved.projectPath, ids: batch.join(',') });
      if (includeTargets) query.set('includeTargets', '1');
      const response = await gateway.requestJson(
        saved.workspaceId, authorize, 'GET', `${countRoute}?${query}`, undefined, signal,
      );
      confirm();
      if (!sourceWorkspace()?.online) return 'source-offline';
      if (response.status === 404) return 'source-upgrade';
      if (response.status === 400 && includeTargets) {
        // The earlier Client validates the exact count query and can still supply counts.
        includeTargets = false;
        return read(batch);
      }
      if (response.status === 413 && batch.length > 1) {
        const middle = Math.ceil(batch.length / 2);
        const first = await read(batch.slice(0, middle));
        return first === 'available' ? read(batch.slice(middle)) : first;
      }
      const parsed = sourceCounts.safeParse(response.body);
      if (response.status !== 200 || !parsed.success) return 'source-unavailable';
      for (const id of batch) {
        if (parsed.data.counts[id]) counts[id] = parsed.data.counts[id];
        if (parsed.data.targets?.[id]) targets[id] = parsed.data.targets[id];
      }
      return 'available';
    };

    for (const batch of chunks([...new Set(ids)])) {
      const state = await read(batch);
      if (state !== 'available') return { state };
    }
    let summaries: Awaited<ReturnType<typeof readExecutionActivities>> | undefined;
    if (includeActivity) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(5500)]);
      // Counts from an older source identify which parents need the original paged reader.
      const legacyIds = Object.keys(counts).filter((id) => counts[id].count > 0 && !targets[id]);
      for (const wave of chunks(legacyIds, 8)) {
        if (deadline.aborted) break;
        await Promise.all(wave.map(async (id) => {
          const addresses: ExecutionAddress[] = [];
          for (let offset = 0; offset <= 4096 && !deadline.aborted; offset += MAIN_NODE_EXECUTION_PAGE_SIZE) {
            const response = await gateway.requestJson(
              saved.workspaceId, authorize, 'GET', sourcePagePath(id, saved.projectPath, offset), undefined, deadline,
            );
            const parsed = sourcePage.safeParse(response.body);
            if (response.status !== 200 || !parsed.success || !parsed.data.page) break;
            const { links, hasMore } = parsed.data.page;
            for (const { workspaceId, sessionId } of links) addresses.push([workspaceId, sessionId]);
            if (!hasMore) break;
          }
          targets[id] = addresses;
        }).map((request) => request.catch((error) => {
          if (!deadline.aborted) throw error;
        })));
      }
      summaries = await readExecutionActivities(gateway, authorize, saved.workspaceId, targets, deadline, includeProjects);
    }
    confirm();
    return { state: 'available', counts, ...summaries };
  }

  app.get(
    '/api/main-node/:revision/execution-counts',
    sendOperation(async (req, signal): Promise<MainNodeExecutionCounts> => {
      const query = countQuery.safeParse(req.query);
      if (!query.success) throw new OperationError('执行记录计数参数无效。', 400);
      return readCounts(sourceForRevision(req, signal), query.data.ids, signal, !!query.data.includeActivity);
    }),
  );

  app.get(
    '/api/main-node/:revision/sessions',
    sendOperation(async (req, signal) => {
      const parsed = listQuery.safeParse(req.query);
      if (!parsed.success) throw new OperationError('筛选参数无效。', 400);
      const source = sourceForRevision(req, signal);
      const { saved, authorize, confirm, sourceWorkspace } = source;
      const query = parsed.data;
      if (query.project !== undefined && query.project !== saved.projectPath)
        throw new OperationError('此项目不属于当前 Main Node 配置。', 403);
      if (!sourceWorkspace()?.online) throw new OperationError('主节点离线。', 503);
      const search = new URLSearchParams({
        project: saved.projectPath, q: query.q ?? '', archived: query.archived,
        subagents: 'false', sort: 'recent', limit: '100',
      });
      if (query.pendingApprovals) search.set('pendingApprovals', query.pendingApprovals);
      const candidates = new Map<string, Session>();
      // The source orders its own filtered pages by original activity. Sort and apply the
      // running filter only after reading the execution activity for every candidate.
      for (let offset = 0; offset <= 100000; offset += 100) {
        search.set('offset', String(offset));
        const response = await gateway.requestJson(
          saved.workspaceId, authorize, 'GET', `/api/sessions?${search}`, undefined, signal,
        );
        confirm();
        const data = sourceList.safeParse(response.body);
        if (response.status !== 200 || !data.success)
          throw new OperationError('暂时无法读取主会话。', 503);
        for (const session of data.data.sessions) {
          if (session.cwd === saved.projectPath && !session.parentId) candidates.set(session.id, session);
        }
        if (offset + 100 >= data.data.total) break;
      }
      const executions = await readCounts(source, [...candidates.keys()], signal, true, true);
      if (!sourceWorkspace()?.online) throw new OperationError('主节点离线。', 503);
      const rows = [...candidates.values()].map((session) => {
        const activity = executions.state === 'available' ? executions.activities?.[session.id] : undefined;
        const display = mainNodeSessionPresentation(session, activity);
        const row: MainNodeSession = {
          ...session,
          executionState: executions.state,
          executionCount: executions.state === 'available' ? executions.counts[session.id] : undefined,
          executionActivity: activity,
          executionProjects: executions.state === 'available' ? executions.projects?.[session.id] : undefined,
        };
        return { row, active: display.status === 'running' || !!session.hasPendingApproval, updatedAt: display.updatedAt };
      });
      const matches = query.status === 'running' ? rows.filter(({ active }) => active) : rows;
      matches.sort((a, b) =>
        (query.sort === 'running' ? Number(b.active) - Number(a.active) : 0) || b.updatedAt - a.updatedAt,
      );
      return { sessions: matches.slice(0, query.limit).map(({ row }) => row), total: matches.length };
    }),
  );

  app.get(
    '/api/main-node/:revision/sessions/:id/executions',
    sendOperation(async (req, signal): Promise<MainNodeExecutions> => {
      const id = String(req.params.id);
      const query = paging.safeParse(req.query);
      if (!validId(id) || !query.success) throw new OperationError('执行记录查询参数无效。', 400);
      const { saved, authorize, confirm, sourceWorkspace } = sourceForRevision(req, signal);
      const workspace = sourceWorkspace();
      if (!workspace) return { state: 'source-unavailable' };
      if (!workspace.online) return { state: 'source-offline' };
      const response = await gateway.requestJson(
        saved.workspaceId,
        authorize,
        'GET',
        sourcePagePath(id, saved.projectPath, query.data.offset),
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
            target: await executionTarget(gateway, authorize, entry, workspace, targetSignal, true),
          };
        }),
      );
      confirm();
      return { state: 'available', records, hasMore, limited };
    }),
  );
}
