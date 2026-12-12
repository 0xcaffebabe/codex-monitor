import { randomUUID } from 'node:crypto';
import type { Express, Request } from 'express';
import { z } from 'zod';
import {
  MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE,
  MAIN_NODE_EXECUTION_PAGE_SIZE,
  MAIN_NODE_EXECUTION_PREVIEW_LENGTH,
  MAIN_NODE_OVERVIEW_MARKDOWN_LIMIT,
  MAIN_NODE_OVERVIEW_PROGRESS_BATCH_SIZE,
  mainNodeExecutionPreview,
  mainNodeSessionPresentation,
  usesMainNodeSessionActivity,
  type MainNodeDispatchReference,
  type MainNodeExecution,
  type MainNodeExecutionActivity,
  type MainNodeExecutionCount,
  type MainNodeExecutionCounts,
  type MainNodeExecutionLink,
  type MainNodeExecutionProjects,
  type MainNodeExecutions,
  type MainNodeOverviewBase,
  type MainNodeOrdinarySession,
  type MainNodeSession,
  type MainNodeTarget,
} from '../../src/control-types.js';
import type { Session, SessionStatus } from '../../src/types.js';
import type { WorkspaceAuth } from '../authorization.js';
import { ControlError } from '../control-error.js';
import { managedBindings, managedDispatches, managedExecutionLinks } from '../main-node-merge-executions.js';
import type { MainNodeOwnership } from '../main-node-merge.js';
import type { CodexSource } from '../source.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { validId } from '../source/session.js';
import type { installAttentionRoute } from './attention-route.js';
import {
  confirmedExecutionTurn, executionBinding, executionKey, executionProcessResponse, executionTurn,
  groupExecutionDispatches, installWorkspaceExecutionTurns, processSummary, readExecutionTurns,
  type ExecutionGateway, type Grant, type OverviewDispatch,
} from './main-node-execution-turns.js';
import {
  mainNodeOverviewBase,
  readOverviewProgress,
  readOverviewWorkspace,
  type ExecutionBindings,
  type MainNodeOverviewServices,
  type TargetSummary,
} from './main-node-overview.js';
import { OperationError, sendOperation } from './operation.js';

const offset = z.coerce.number().int().min(0).max(4096).default(0);
const paging = z.strictObject({ offset });
const executionPaging = paging.extend({ includeDispatches: z.literal('1').optional() });
const project = z.string().min(1).max(1000);
const sourceQuery = paging.extend({ project, includeDispatches: z.literal('1').optional() });
const validSessionId = z.string().refine(validId);
const idsQuery = z.strictObject({
  ids: z
    .string()
    .max(37 * MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE)
    .transform((ids) => ids.split(','))
    .pipe(z.array(validSessionId).min(1).max(MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE)),
});
const countQuery = idsQuery.extend({ includeActivity: z.literal('1').optional() });
const sourceCountQuery = idsQuery.extend({
  project,
  includeTargets: z.literal('1').optional(),
  includeUnresolved: z.enum(['1', 'current']).optional(),
  includeLastUserMessages: z.literal('1').optional(),
});
const targetBatchQuery = idsQuery.extend({
  includeProject: z.literal('1').optional(),
  includeSummary: z.literal('1').optional(),
  includeLatestActivity: z.enum(['1', 'markdown']).optional(),
  includeLatestToolCall: z.literal('1').optional(),
  includeLatestProcess: z.literal('1').optional(),
  includeProcessTime: z.literal('1').optional(),
});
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
  unresolved: z.record(validSessionId, z.array(address).max(4096)).optional(),
  latestTurns: z.record(validSessionId, z.strictObject({
    turnId: z.string().min(1).max(200), startedAt: z.number().positive().max(8.64e15),
  })).optional(),
  lastUserMessages: z.record(validSessionId, z.number().positive().max(8.64e15)).optional(),
});
type BindingOptions = {
  includeTargets?: boolean;
  includeUnresolved?: boolean;
  includeLastUserMessages?: boolean;
};
const link = z.strictObject({
  workspaceId,
  sessionId: z.uuid(),
  originTurnId: z.string().min(1).max(150),
  dispatchedAt: z.number().int().min(0).max(8.64e15),
  dispatchCount: z.number().int().positive().max(4096),
  dispatches: z.array(z.strictObject({
    requestId: z.uuid(),
    originTurnId: z.string().min(1).max(150),
    dispatchedAt: z.number().int().min(0).max(8.64e15),
  })).max(4096).optional(),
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

function sourcePagePath(id: string, project: string, offset: number, includeDispatches = false) {
  const query = new URLSearchParams({ project, offset: String(offset) });
  if (includeDispatches) query.set('includeDispatches', '1');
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
const overviewToolCall = z.strictObject({
  eventId: z.string().min(1).max(512), occurredAt: targetUpdatedAt,
}).optional().catch(undefined);
const projectName = z.string().max(1000);
const activitySummary = z.strictObject({
  text: z.string().trim().min(1).max(2 * MAIN_NODE_EXECUTION_PREVIEW_LENGTH).transform(mainNodeExecutionPreview),
  occurredAt: z.number().positive().max(8.64e15),
});
const latestActivity = activitySummary.optional().catch(undefined);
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
    latestTurn: z.string().optional(),
  }).nullable(),
});
const batchTarget = targetActivity.extend({
  project: projectName.optional().catch(undefined),
  title: z.string().max(500).optional(),
  archived: z.boolean().optional(),
  latestActivity: activitySummary.extend({
    markdown: z.string().max(MAIN_NODE_OVERVIEW_MARKDOWN_LIMIT).refine((text) => /\S/u.test(text)).optional().catch(undefined),
  }).optional().catch(undefined),
  latestToolCall: overviewToolCall,
  latestProcess: processSummary,
});
const targetBatch = z.strictObject({ targets: z.record(validSessionId, batchTarget) });
const overviewLookup = z.strictObject({ snapshot: z.uuid() });
const overviewProgress = overviewLookup.extend({
  parents: z.array(validSessionId).max(MAIN_NODE_OVERVIEW_PROGRESS_BATCH_SIZE),
  standalone: z.array(validSessionId).max(MAIN_NODE_OVERVIEW_PROGRESS_BATCH_SIZE).default([]),
}).refine(({ parents, standalone }) => parents.length + standalone.length > 0 &&
  parents.length + standalone.length <= MAIN_NODE_OVERVIEW_PROGRESS_BATCH_SIZE);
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
  lastUserMessages: sourceCounts.shape.lastUserMessages,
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
    subagent: z.boolean().optional(),
    latestTurn: z.string().optional(),
    hasPendingApproval: z.literal(true).optional(),
  }) satisfies z.ZodType<Session>).max(100),
});

async function readOrdinarySessions(gateway: ExecutionGateway, authorize: Grant, id: string, signal: AbortSignal, excludeProject?: string) {
  const search = new URLSearchParams({
    archived: 'all', subagents: 'false', sort: 'recent', limit: '100', includeLastUserMessages: '1',
  });
  const admin = authorize()?.user.role === 'admin';
  if (admin) search.set('pendingApprovals', 'true');
  const sessions = new Map<string, MainNodeOrdinarySession & { hasPendingApproval?: true }>();
  for (let offset = 0; offset <= 100000; offset += 100) {
    search.set('offset', String(offset));
    const read = () => gateway.requestJson(id, authorize, 'GET', `/api/sessions?${search}`, undefined, signal);
    let response = await read();
    if (response.status === 400 && search.has('includeLastUserMessages')) {
      search.delete('includeLastUserMessages');
      response = await read();
    }
    const page = sourceList.safeParse(response.body);
    if (response.status === 401 || response.status === 403)
      throw new OperationError('无权读取普通会话。', response.status);
    if (response.status !== 200 || !page.success) throw new OperationError('暂时无法读取普通会话。', 503);
    for (const session of page.data.sessions) {
      if (session.parentId || session.subagent || session.cwd === excludeProject) continue;
      const { id, title, project, createdAt, updatedAt, status, archived, hasPendingApproval } = session;
      sessions.set(id, { id, title, project, createdAt, updatedAt, status, archived,
        lastUserMessageAt: page.data.lastUserMessages?.[id], hasPendingApproval: admin ? hasPendingApproval : undefined });
    }
    if (offset + 100 >= page.data.total) break;
  }
  return [...sessions.values()];
}

export function installWorkspaceExecutionRoutes(
  app: Express,
  source: Pick<CodexSource, 'getMany' | 'overview' | 'mainNodeExecutions' | 'mainNodeExecutionBatch' |
    'mainNodeExecutionTarget' | 'mainNodeLatestActivity' | 'mainNodeLatestToolCall' | 'mainNodeLatestProcess' | 'mainNodeExecutionTurn'>,
  readSessionInteraction: ReturnType<typeof installAttentionRoute>,
) {
  installWorkspaceExecutionTurns(app, source);
  app.get(
    countRoute,
    sendOperation(async (req, signal) => {
      const query = sourceCountQuery.safeParse(req.query);
      if (!query.success) throw new OperationError('执行记录计数参数无效。', 400);
      return source.mainNodeExecutionBatch(
        query.data.ids, query.data.project, signal, {
          includeTargets: !!query.data.includeTargets,
          includeUnresolved: query.data.includeUnresolved === 'current' ? 'current' : !!query.data.includeUnresolved,
          includeLastUserMessages: !!query.data.includeLastUserMessages,
        },
      );
    }),
  );
  app.get(
    targetBatchRoute,
    sendOperation(async (req, signal) => {
      const query = targetBatchQuery.safeParse(req.query);
      if (!query.success) throw new OperationError('执行会话查询参数无效。', 400);
      const { ids, includeSummary, includeLatestActivity, includeLatestToolCall, includeLatestProcess, includeProject, includeProcessTime } = query.data;
      const sessions = await source.getMany(ids);
      if (includeSummary && !sessions.length && !(await source.overview()).source.available)
        throw new OperationError('目标会话索引暂不可读。', 503);
      const activity = new Map<string, {
        latestActivity?: z.infer<typeof latestActivity>;
        latestToolCall?: z.infer<typeof overviewToolCall>;
        latestProcess?: z.infer<typeof processSummary>;
      }>();
      if (includeLatestActivity || includeLatestToolCall || includeLatestProcess) {
        for (const batch of chunks(sessions, 8)) {
          signal.throwIfAborted();
          await Promise.all(batch.map(async (session) => {
            const [latestActivity, latestToolCall, latestProcess] = await Promise.all([
              includeLatestActivity ? source.mainNodeLatestActivity(session, signal, includeLatestActivity === 'markdown') : undefined,
              includeLatestToolCall ? source.mainNodeLatestToolCall(session, signal).catch(() => undefined) : undefined,
              includeLatestProcess ? source.mainNodeLatestProcess(session, signal).catch(() => undefined) : undefined,
            ]);
            activity.set(session.id, {
              latestActivity, latestToolCall, latestProcess: executionProcessResponse(latestProcess, !!includeProcessTime),
            });
          }));
        }
      }
      return {
        targets: Object.fromEntries(sessions.map(({ id, status, updatedAt, project, title, archived }) => [
          id, {
            status,
            updatedAt: targetUpdatedAt.parse(updatedAt),
            ...((includeProject || includeSummary) && { project: project.slice(0, 1000) }),
            ...(includeSummary && { title: title.slice(0, 500), archived }),
            ...activity.get(id),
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
      const page = await source.mainNodeExecutions(id, query.data.project, query.data.offset, !!query.data.includeDispatches);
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
          latestTurn: req.query.includeTurn === '1' ? session.latestTurn : undefined,
        },
      };
    }),
  );
}

type Workspace = ReturnType<ExecutionGateway['list']>[number];

async function executionTarget(
  gateway: ExecutionGateway,
  authorize: Grant,
  entry: Pick<MainNodeExecutionLink, 'workspaceId' | 'sessionId'>,
  workspace: Workspace | undefined,
  signal: AbortSignal,
  includeLatestActivity = false,
  includeTurn = false,
): Promise<MainNodeExecution['target']> {
  if (!workspace) return { state: 'missing-workspace' };
  if (!workspace.online) return { state: 'offline' };
  try {
    const query = new URLSearchParams({ includeUpdatedAt: '1' });
    if (includeTurn) query.set('includeTurn', '1');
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

async function readExecutionTargets(
  gateway: ExecutionGateway,
  authorize: Grant,
  addresses: Iterable<ExecutionAddress>,
  signal: AbortSignal,
  mode: 'activity' | 'projects' | 'summary' | 'progress',
) {
  const workspaces = new Map(gateway.list(false).map((item) => [item.id, item]));
  const targets = new Map<string, Set<string>>();
  for (const [workspaceId, sessionId] of addresses) {
    if (!workspaces.get(workspaceId)?.online) continue;
    if (!targets.has(workspaceId)) targets.set(workspaceId, new Set());
    targets.get(workspaceId)!.add(sessionId);
  }
  const resolved = new Map<string, TargetSummary>();
  const missing = new Set<string>();
  const upgrades = new Set<string>();
  let unavailable = false;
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
      if (mode === 'projects') query.set('includeProject', '1');
      if (mode === 'summary') query.set('includeSummary', '1');
      if (mode === 'progress') {
        query.set('includeLatestActivity', 'markdown');
        query.set('includeLatestToolCall', '1');
      }
      let response = await read();
      if (mode === 'progress' && response.status === 400) {
        query.delete('includeLatestToolCall');
        query.set('includeLatestProcess', '1');
        query.set('includeProcessTime', '1');
        response = await read();
      }
      if (mode === 'progress' && response.status === 400) {
        query.set('includeLatestActivity', '1');
        response = await read();
      }
      if (mode === 'progress' && response.status === 400) {
        query.delete('includeProcessTime');
        response = await read();
      }
      if (mode === 'progress' && response.status === 400) {
        query.delete('includeLatestProcess');
        response = await read();
      }
      if (mode === 'progress' && response.status !== 200) {
        if (response.status === 401 || response.status === 403)
          throw new OperationError('无权读取会话进展。', response.status);
        // Older Clients can lack the batch progress route.
        unavailable ||= response.status !== 404 && response.status !== 400;
        return;
      }
      if (mode === 'summary' && response.status === 400) {
        // A Client can supply the previous activity projection while titles are unavailable.
        query.delete('includeSummary');
        response = await read();
      }
      if (mode === 'summary' && response.status === 404) {
        ids.forEach((id) => upgrades.add(`${workspaceId}:${id}`));
        return;
      }
      if (response.status === 400 && mode === 'projects') {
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
            const key = `${workspaceId}:${sessionId}`;
            if (target) resolved.set(key, target);
            else missing.add(key);
          }
        } else unavailable = true;
      } else unavailable = true;
    }).map((request) => request.catch((error) => {
      if (!signal.aborted) throw error;
    })));
  }
  return { resolved, missing, upgrades, unavailable };
}

function readExecutionActivities(
  sourceId: string,
  links: Record<string, ExecutionAddress[]>,
  resolved: Map<string, TargetSummary>,
  workspaces: Map<string, Workspace>,
  includeProjects: boolean,
  dispatches: ReturnType<typeof groupExecutionDispatches>,
  exact: Awaited<ReturnType<typeof readExecutionTurns>>,
) {
  const activities: Record<string, MainNodeExecutionActivity> = {};
  const projects: Record<string, MainNodeExecutionProjects> = {};
  for (const [parent, addresses] of Object.entries(links)) {
    let running = false;
    let updatedAt: number | undefined;
    const locations = new Set<string>();
    for (const [workspaceId, sessionId] of addresses) {
      const target = resolved.get(`${workspaceId}:${sessionId}`);
      const workspace = workspaces.get(workspaceId);
      if (includeProjects && workspace && target?.project)
        locations.add(`${workspace.name} / ${target.project}`);
      if (workspaceId === sourceId && sessionId === parent) continue;
      const binding = executionBinding(dispatches.get(parent)?.get(executionKey([workspaceId, sessionId])), exact);
      running ||= target?.status === 'running' && (binding.state !== 'turn' || binding.managing);
      const activity = binding.state === 'turn' ? binding.activity :
        usesMainNodeSessionActivity(binding) ? target : undefined;
      if (activity?.updatedAt !== undefined) updatedAt = Math.max(updatedAt ?? 0, activity.updatedAt);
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

function mergeDispatches(links: MainNodeExecutionLink[], dispatches: OverviewDispatch[]) {
  const records = new Map(links.map((link) => [`${link.workspaceId}:${link.sessionId}`, link]));
  const references = new Map<string, Map<string, MainNodeDispatchReference>>();
  for (const { originTurnId, result } of dispatches) {
    const { workspaceId, sessionId, requestId, turnId, deliveryState } = result;
    if (!sessionId || deliveryState !== 'succeeded') continue;
    const key = `${workspaceId}:${sessionId}`;
    const record = records.get(key);
    let requests = references.get(key);
    if (!requests) {
      requests = new Map(record?.dispatches?.map((reference) => [reference.requestId, reference]));
      references.set(key, requests);
    }
    const dispatchedAt = requests.get(requestId)?.dispatchedAt ?? 0;
    requests.set(requestId, { requestId, originTurnId, turnId, dispatchedAt });
    records.set(key, {
      workspaceId, sessionId,
      originTurnId: record?.originTurnId ?? originTurnId,
      dispatchedAt: record?.dispatchedAt ?? dispatchedAt,
      dispatchCount: Math.max(record?.dispatchCount ?? 0, requests.size),
      dispatches: [...requests.values()],
    });
  }
  return [...records.values()].sort((a, b) => b.dispatchedAt - a.dispatchedAt);
}

export function installMainNodeExecutionRoute(
  app: Express,
  auth: Pick<WorkspaceAuth, 'authenticate'>,
  gateway: ExecutionGateway & Pick<WorkspaceGateway, 'overviewProgress'>,
  target: () => MainNodeTarget | null,
  overview: MainNodeOverviewServices,
) {
  const progressCache = gateway.overviewProgress;
  type OverviewSnapshot = {
    expires: number;
    revision: string;
    device: string;
    role: 'admin' | 'viewer';
    scope: ReturnType<typeof mainNodeOverviewBase>['scope'];
    base?: Omit<MainNodeOverviewBase, 'snapshot'>;
  };
  const overviewSnapshots = new Map<string, OverviewSnapshot>();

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

  async function readBindings(
    source: ReturnType<typeof sourceForRevision>,
    ids: string[],
    signal: AbortSignal,
    { includeTargets, includeUnresolved, includeLastUserMessages }: BindingOptions,
  ) {
    const { saved, authorize, confirm, sourceWorkspace } = source;
    const workspace = sourceWorkspace();
    const needTargets = includeTargets;
    const counts: Record<string, MainNodeExecutionCount> = {};
    const targets: Record<string, ExecutionAddress[]> = {};
    const unresolved: Record<string, ExecutionAddress[]> = {};
    const latestTurns: NonNullable<ExecutionBindings['latestTurns']> = {};
    const lastUserMessages: Record<string, number> = {};
    let unresolvedMode: 'current' | '1' | undefined = includeUnresolved ? 'current' : undefined;
    const result = (state: ExecutionBindings['state']) => ({
      bindings: { state, counts, targets, unresolved, latestTurns },
      lastUserMessages,
    });
    if (!workspace) return result('source-unavailable');
    if (!workspace.online) return result('source-offline');

    const read = async (batch: string[]): Promise<MainNodeExecutionCounts['state']> => {
      const query = new URLSearchParams({ project: saved.projectPath, ids: batch.join(',') });
      if (includeTargets) query.set('includeTargets', '1');
      if (unresolvedMode) query.set('includeUnresolved', unresolvedMode);
      if (includeLastUserMessages) query.set('includeLastUserMessages', '1');
      const response = await gateway.requestJson(
        saved.workspaceId, authorize, 'GET', `${countRoute}?${query}`, undefined, signal,
      );
      confirm();
      if (!sourceWorkspace()?.online) return 'source-offline';
      if (response.status === 404) return 'source-upgrade';
      if (response.status === 400 && unresolvedMode === 'current') {
        unresolvedMode = '1';
        return read(batch);
      }
      if (response.status === 400 && includeLastUserMessages) {
        includeLastUserMessages = false;
        return read(batch);
      }
      if (response.status === 400 && unresolvedMode) {
        unresolvedMode = undefined;
        return read(batch);
      }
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
        if (parsed.data.unresolved?.[id]) unresolved[id] = parsed.data.unresolved[id];
        if (parsed.data.latestTurns?.[id]) latestTurns[id] = parsed.data.latestTurns[id];
        const lastUserMessage = parsed.data.lastUserMessages?.[id];
        if (lastUserMessage !== undefined) lastUserMessages[id] = lastUserMessage;
      }
      return 'available';
    };

    for (const batch of chunks([...new Set(ids)])) {
      const state = await read(batch);
      if (state !== 'available') return result(state);
    }
    if (needTargets) {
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
    }
    confirm();
    return result('available');
  }

  async function readManagementBindings(
    source: ReturnType<typeof sourceForRevision>, ids: string[], signal: AbortSignal,
    ownership: MainNodeOwnership | undefined, options: BindingOptions,
  ) {
    const transferred = ownership?.hasTransfers;
    const origins = transferred ? [...new Set(ids.flatMap((id) => ownership.origins(id)))] : ids;
    const bindingIds = transferred && options.includeLastUserMessages ? [...origins, ...ids] : origins;
    const { bindings, lastUserMessages } = await readBindings(source, bindingIds, signal, {
      ...options, includeTargets: options.includeTargets || !!transferred,
    });
    const originalDispatches = (transferred || options.includeUnresolved || options.includeTargets)
      ? overview.dispatches(source.saved.workspaceId, origins)
      : [];
    const dispatches = transferred ? managedDispatches(ownership, originalDispatches) : originalDispatches;
    return {
      bindings: transferred ? managedBindings(ownership, ids, bindings, dispatches) : bindings,
      lastUserMessages,
      dispatches,
      origins,
    };
  }

  async function readCounts(
    source: ReturnType<typeof sourceForRevision>,
    ids: string[],
    signal: AbortSignal,
    includeActivity: boolean,
    includeProjects = false,
    ownership = overview.ownership?.(source.saved),
  ): Promise<MainNodeExecutionCounts> {
    const { bindings: { counts, state, targets }, dispatches } =
      await readManagementBindings(source, ids, signal, ownership, { includeTargets: includeActivity });
    if (ownership?.hasTransfers) for (const id of ids) {
      const manager = ownership.managerOf(id);
      if (manager !== id) counts[id] = { count: 0, limited: false, managingSessionId: manager };
    }
    if (state !== 'available') return { state };
    if (!includeActivity) return { state, counts };
    const grouped = groupExecutionDispatches(dispatches);
    for (const [parent, children] of grouped) {
      const addresses = new Map((targets[parent] ?? []).map((address) => [executionKey(address), address]));
      for (const [key, { latest: { result } }] of children) {
        if (result.deliveryState === 'succeeded' && result.sessionId) addresses.set(key, [result.workspaceId, result.sessionId]);
      }
      targets[parent] = [...addresses.values()];
      if (addresses.size > (counts[parent]?.count ?? 0))
        counts[parent] = { count: addresses.size, limited: counts[parent]?.limited ?? true };
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5500)]);
    const addresses = Object.entries(targets).flatMap(([parent, addresses]) => includeProjects
      ? addresses
      : addresses.filter(([workspaceId, sessionId]) => workspaceId !== source.saved.workspaceId || sessionId !== parent),
    );
    const exactTurns = dispatches.flatMap((dispatch) => {
      const turn = executionTurn(dispatch);
      return turn ? [turn] : [];
    });
    const [{ resolved }, turns] = await Promise.all([
      readExecutionTargets(gateway, source.authorize, addresses, deadline, includeProjects ? 'projects' : 'activity'),
      readExecutionTurns(gateway, source.authorize, exactTurns, deadline),
    ]);
    source.confirm();
    const workspaces = new Map(gateway.list(false).map((item) => [item.id, item]));
    return { state, counts, ...readExecutionActivities(source.saved.workspaceId, targets, resolved, workspaces, includeProjects, grouped, turns) };
  }

  async function readParents(
    source: ReturnType<typeof sourceForRevision>,
    signal: AbortSignal,
    { q = '', archived, pendingApprovals }: Pick<z.infer<typeof listQuery>, 'q' | 'archived' | 'pendingApprovals'>,
  ) {
    const { saved, authorize, confirm, sourceWorkspace } = source;
    if (!sourceWorkspace()?.online) throw new OperationError('主节点离线。', 503);
    const search = new URLSearchParams({
      project: saved.projectPath, q, archived, subagents: 'false', sort: 'recent', limit: '100',
    });
    if (pendingApprovals) search.set('pendingApprovals', pendingApprovals);
    const candidates = new Map<string, Session>();
    // A child's activity and search terms can affect a parent beyond the source's first page.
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
        if (session.cwd === saved.projectPath && !session.parentId && !session.subagent) candidates.set(session.id, session);
      }
      if (offset + 100 >= data.data.total) break;
    }
    return [...candidates.values()];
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
      const { saved, sourceWorkspace } = source;
      const query = parsed.data;
      if (query.project !== undefined && query.project !== saved.projectPath)
        throw new OperationError('此项目不属于当前 Main Node 配置。', 403);
      const candidates = await readParents(source, signal, query);
      const executions = await readCounts(source, candidates.map(({ id }) => id), signal, true, true);
      if (!sourceWorkspace()?.online) throw new OperationError('主节点离线。', 503);
      const rows = candidates.map((session) => {
        const activity = executions.state === 'available' ? executions.activities?.[session.id] : undefined;
        const display = mainNodeSessionPresentation(session, activity);
        const row: MainNodeSession = {
          ...session,
          executionState: executions.state,
          executionCount: executions.state === 'available' ? executions.counts[session.id] : undefined,
          executionActivity: activity,
          executionProjects: executions.state === 'available' ? executions.projects?.[session.id] : undefined,
          managingSessionId: executions.state === 'available' ? executions.counts[session.id]?.managingSessionId : undefined,
        };
        return { row, active: display.status === 'running', updatedAt: display.updatedAt };
      });
      const matches = query.status === 'running' ? rows.filter(({ active }) => active) : rows;
      matches.sort((a, b) =>
        (query.sort === 'running' ? Number(b.active) - Number(a.active) : 0) || b.updatedAt - a.updatedAt,
      );
      return { sessions: matches.slice(0, query.limit).map(({ row }) => row), total: matches.length };
    }),
  );

  app.get(
    '/api/main-node/:revision/overview',
    sendOperation(async (req, signal): Promise<MainNodeOverviewBase> => {
      if (Object.keys(req.query).length) throw new OperationError('请刷新页面后重新读取任务全览。', 400);
      const source = sourceForRevision(req, signal);
      const identity = source.authorize();
      if (!identity) throw new OperationError('登录已过期，请重新登录', 401);
      const sourceNode = source.sourceWorkspace();
      if (sourceNode && !sourceNode.online) {
        const previous = [...overviewSnapshots].reverse().find(([, entry]) => entry.base && entry.expires > Date.now() &&
          entry.device === identity.sessionId && entry.role === identity.user.role && entry.revision === source.saved.revision);
        if (!previous) throw new OperationError('主节点离线。', 503);
        const [snapshot, entry] = previous;
        const cache = progressCache.begin(JSON.stringify([entry.device, entry.role, entry.revision]), sourceNode.id);
        const nodes = new Map(gateway.list(false).map((node) => [node.id, node]));
        const groups = entry.base!.groups.filter(({ parent }) => cache.read(parent.id)).map(({ parent, links }) => ({
          parent: { ...parent, status: 'stale' as const, hasPendingApproval: undefined, executionState: 'source-offline' as const },
          associationsComplete: false, unconfirmedDelivery: false,
          links: links.map(({ workspaceId, sessionId, binding }) => ({ workspaceId, sessionId, binding })),
        }));
        if (!groups.length) throw new OperationError('主节点离线。', 503);
        return { snapshot, groups, workspaces: entry.base!.workspaces.map(({ id, lookupKey }) => ({
          id, lookupKey, name: nodes.get(id)?.name ?? null, online: !!nodes.get(id)?.online,
        })) };
      }
      const parents = await readParents(source, signal, { archived: 'all', pendingApprovals: 'true' });
      const ids = parents.map(({ id }) => id);
      if (!ids.length) {
        const result = await gateway.requestJson(source.saved.workspaceId, source.authorize, 'GET', '/api/overview', undefined, signal);
        if (result.status !== 200 || !z.object({ source: z.object({ available: z.literal(true) }) }).safeParse(result.body).success)
          throw new OperationError('主会话索引暂不可读。', 503);
      }
      const ownership = overview.ownership?.(source.saved);
      const { bindings, lastUserMessages, dispatches, origins } = await readManagementBindings(source, ids, signal, ownership, {
        includeTargets: true, includeUnresolved: true, includeLastUserMessages: true,
      });
      const originalWaiting = overview.waiting(source.saved, origins);
      const waiting = new Map<string, Set<string>>();
      for (const [origin, children] of originalWaiting) {
        const manager = ownership?.managerOf(origin) ?? origin;
        const combined = waiting.get(manager) ?? new Set<string>();
        for (const child of children) combined.add(child);
        waiting.set(manager, combined);
      }
      source.confirm();
      if (identity.user.role !== source.authorize()?.user.role) throw new OperationError('访问权限已变更，请重新读取。', 403);
      if (!source.sourceWorkspace()?.online) throw new OperationError('主节点离线。', 503);
      const { base, scope } = mainNodeOverviewBase({
        workspaces: gateway.list(false), target: source.saved, parents, bindings, lastUserMessages, dispatches,
        waiting, ownership, admin: identity.user.role === 'admin',
      });
      const now = Date.now();
      for (const [id, saved] of overviewSnapshots) {
        if (saved.expires <= now || saved.revision !== source.saved.revision) overviewSnapshots.delete(id);
        else if (saved.device === identity.sessionId) saved.base = undefined;
      }
      if (overviewSnapshots.size >= 128) overviewSnapshots.delete(overviewSnapshots.keys().next().value!);
      const snapshot = randomUUID();
      overviewSnapshots.set(snapshot, {
        expires: now + 30000, revision: source.saved.revision, device: identity.sessionId, role: identity.user.role, scope, base,
      });
      return { ...base, snapshot };
    }),
  );

  async function readOverviewSlice(req: Request, signal: AbortSignal, snapshotId: string, progress?: z.infer<typeof overviewProgress>) {
    const source = sourceForRevision(req, signal);
    const snapshot = overviewSnapshots.get(snapshotId);
    if (!snapshot || snapshot.expires <= Date.now() || snapshot.revision !== source.saved.revision)
      throw new OperationError('全览已更新，正在重新读取工作空间。', 410);
    const authorize: Grant = () => {
      const identity = source.authorize();
      return identity?.sessionId === snapshot.device && identity.user.role === snapshot.role &&
        target()?.revision === snapshot.revision ? identity : null;
    };
    const confirm = () => {
      source.confirm();
      if (!authorize()) throw new OperationError('访问权限已变更，请重新读取。', 403);
    };
    confirm();
    const workspaceId = String(req.params.workspaceId);
    const scope = snapshot.scope.get(workspaceId);
    if (!scope) throw new OperationError('该工作空间不在全览范围内。', 403);
    const node = () => gateway.list().find(({ id }) => id === workspaceId);
    const current = node();
    if (!current) throw new OperationError('目标工作空间不可用。', 403);
    const cache = progressCache.begin(JSON.stringify([snapshot.device, snapshot.role, snapshot.revision]), workspaceId);
    const confirmRead = () => {
      confirm();
      const latest = node();
      if (!latest || latest.connectionId !== current.connectionId) throw new OperationError('工作空间连接已变更。', 409);
    };
    if (!current.online && !progress) {
      const standalone = scope.standalone && cache.standalone().filter(({ id }) => !scope.sessions.has(id) && !scope.parents.has(id));
      if (standalone) scope.standalone = new Map(standalone.map((session) => [session.id, session]));
      return { targets: {}, blockers: {}, turns: {}, standalone };
    }
    const timeout = AbortSignal.timeout(8000);
    const operation = new AbortController();
    const deadline = AbortSignal.any([signal, timeout, operation.signal]);
    try {
      if (progress) {
        return await readOverviewProgress(workspaceId, scope, progress.parents, progress.standalone, deadline,
          (addresses, abort) => readExecutionTargets(gateway, authorize, addresses, abort, 'progress'), cache, confirmRead);
      }
      const result = await readOverviewWorkspace(gateway, authorize, workspaceId, scope, deadline,
        (addresses, abort) => readExecutionTargets(gateway, authorize, addresses, abort, 'summary'),
        () => readOrdinarySessions(gateway, authorize, workspaceId, deadline,
          workspaceId === source.saved.workspaceId ? source.saved.projectPath : undefined));
      if (timeout.aborted) throw timeout.reason;
      confirmRead();
      if (result.standalone) scope.standalone = new Map(result.standalone.map((session) => [session.id, session]));
      for (const [id, target] of Object.entries(result.targets)) if (target.state === 'missing-session') cache.forget(id);
      if (scope.standalone) {
        for (const { id } of cache.standalone()) {
          if (!scope.standalone.has(id) && !scope.sessions.has(id)) cache.forget(id);
        }
      }
      return result;
    } catch (error) {
      confirm();
      if (!progress && error instanceof OperationError && [401, 403].includes(error.status)) {
        scope.standalone?.clear();
        for (const { id } of cache.standalone()) cache.forget(id);
      }
      if (error instanceof OperationError && [400, 401, 403, 409].includes(error.status)) throw error;
      if (timeout.aborted) throw new OperationError('工作空间读取超时。', 504);
      throw error;
    } finally {
      operation.abort();
    }
  }

  const overviewWorkspaceRoute = '/api/main-node/:revision/overview/workspaces/:workspaceId';
  app.get(overviewWorkspaceRoute, sendOperation((req, signal) => {
    const query = overviewLookup.safeParse(req.query);
    if (!query.success) throw new OperationError('全览工作空间查询参数无效。', 400);
    return readOverviewSlice(req, signal, query.data.snapshot);
  }));
  app.post(overviewWorkspaceRoute + '/progress', sendOperation((req, signal) => {
    const input = overviewProgress.safeParse(req.body);
    if (!input.success) throw new OperationError('全览进展查询参数无效。', 400);
    return readOverviewSlice(req, signal, input.data.snapshot, input.data);
  }));

  app.get(
    '/api/main-node/:revision/sessions/:id/executions',
    sendOperation(async (req, signal): Promise<MainNodeExecutions> => {
      const id = String(req.params.id);
      const query = executionPaging.safeParse(req.query);
      if (!validId(id) || !query.success) throw new OperationError('执行记录查询参数无效。', 400);
      const { saved, authorize, confirm, sourceWorkspace } = sourceForRevision(req, signal);
      const workspace = sourceWorkspace();
      if (!workspace) return { state: 'source-unavailable' };
      if (!workspace.online) return { state: 'source-offline' };
      let includeDispatches = !!query.data.includeDispatches;
      const ownership = overview.ownership?.(saved);
      const transferred = ownership?.hasTransfers;
      const originals = transferred ? ownership.origins(id) : [id];
      const historical = transferred && !originals.length;
      const origins = historical ? [id] : originals;
      const originalDispatches = (includeDispatches || transferred) ? overview.dispatches(saved.workspaceId, origins) : [];
      const dispatches = historical ? originalDispatches.map((dispatch) => ({ ...dispatch, managing: false })) :
        transferred ? managedDispatches(ownership, originalDispatches) : originalDispatches;
      if (historical && !includeDispatches)
        return { state: 'available', records: [], hasMore: false, limited: false };
      if (transferred) includeDispatches = true;
      const request = (origin: string, offset: number) => gateway.requestJson(
        saved.workspaceId, authorize, 'GET', sourcePagePath(origin, saved.projectPath, offset, includeDispatches),
        undefined, signal,
      );
      const readPage = async (origin: string, offset: number) => {
        let response = await request(origin, offset);
        if (response.status === 400 && includeDispatches) {
          includeDispatches = false;
          response = await request(origin, offset);
        }
        return response;
      };
      const gather = transferred || dispatches.length > 0;
      const start = gather ? 0 : query.data.offset;
      const response = await readPage(id, start);
      confirm();
      if (response.status === 403)
        throw new OperationError('此会话不属于当前 Main Node 项目。', 403);
      if (!sourceWorkspace()?.online) return { state: 'source-offline' };
      if (response.status === 404) return { state: 'source-upgrade' };
      const parsed = sourcePage.safeParse(response.body);
      if (response.status !== 200 || !parsed.success || (!parsed.data.page && !transferred && !dispatches.length))
        return { state: 'source-unavailable' };
      let { links, hasMore, limited } = parsed.data.page ?? { links: [], hasMore: false, limited: true };
      if (gather) {
        const byOrigin = new Map([[id, links]]);
        for (const origin of origins) {
          const original = origin === id ? links : [];
          byOrigin.set(origin, original);
          let more = origin === id ? hasMore : true;
          for (let offset = origin === id ? MAIN_NODE_EXECUTION_PAGE_SIZE : 0;
            more && offset <= 4096; offset += MAIN_NODE_EXECUTION_PAGE_SIZE) {
            const next = await readPage(origin, offset);
            const page = sourcePage.safeParse(next.body);
            if (next.status !== 200 || !page.success || !page.data.page) break;
            original.push(...page.data.page.links);
            more = page.data.page.hasMore;
            limited ||= page.data.page.limited;
          }
          limited ||= more;
        }
        const records = transferred && !historical
          ? managedExecutionLinks(ownership, id, byOrigin, dispatches)
          : mergeDispatches(links, dispatches);
        hasMore = query.data.offset + MAIN_NODE_EXECUTION_PAGE_SIZE < records.length;
        links = records.slice(query.data.offset, query.data.offset + MAIN_NODE_EXECUTION_PAGE_SIZE);
        limited ||= dispatches.some(({ result }) => result.deliveryState !== 'succeeded' &&
          result.status !== 'delivery_failed' && result.status !== 'cancelled');
      }
      const workspaces = new Map(gateway.list(false).map((item) => [item.id, item]));
      const deliveryIssues = query.data.offset === 0
        ? dispatches.flatMap(({ originTurnId, originSessionId, result }) => {
            if (result.deliveryState === 'succeeded' && result.sessionId) return [];
            const state = result.status === 'delivery_failed' ? 'failed' as const
              : result.status === 'cancelled' ? 'cancelled' as const
              : result.status === 'offline' ? 'offline' as const
              : result.deliveryState === 'queued' ? 'queued' as const : 'unconfirmed' as const;
            return [{
              state, requestId: result.requestId, originTurnId, originSessionId,
              workspaceName: workspaces.get(result.workspaceId)?.name ?? result.workspaceId,
            }];
          })
        : [];
      const targetSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      const grouped = groupExecutionDispatches(dispatches).get(id);
      const selected = links.map((entry) => grouped?.get(executionKey([entry.workspaceId, entry.sessionId])));
      const turns = await readExecutionTurns(gateway, authorize, selected.flatMap((dispatch) => {
        const turn = confirmedExecutionTurn(dispatch);
        return turn ? [turn] : [];
      }), targetSignal, { progress: true });
      const records = await Promise.all(
        links.map(async (entry, index) => {
          const workspace = workspaces.get(entry.workspaceId);
          const binding = (query.data.includeDispatches || transferred) ? executionBinding(selected[index], turns) : undefined;
          const target = await executionTarget(gateway, authorize, entry, workspace, targetSignal, true, !!binding);
          if (binding && target.state === 'available') {
            const activity = binding.state === 'turn' ? binding.activity : undefined;
            if (!usesMainNodeSessionActivity(binding)) {
              target.session.latestActivity = activity?.latestActivity;
              target.session.updatedAt = activity?.updatedAt;
            }
            if (binding.state !== 'turn' || !binding.managing || activity?.status !== 'running' ||
                target.session.latestTurn !== binding.turnId) target.session.interaction = undefined;
          }
          return {
            ...entry,
            workspaceName: workspace?.name ?? null,
            target,
            ...(binding && { binding }),
          };
        }),
      );
      confirm();
      return { state: 'available', records, hasMore, limited, ...(deliveryIssues.length > 0 && { deliveryIssues }) };
    }),
  );
}
