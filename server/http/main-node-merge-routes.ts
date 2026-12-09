import type { Express, Request } from 'express';
import { z } from 'zod';
import type { MainNodeMergeCandidate, MainNodeMergeCandidates, MainNodeTarget } from '../../src/control-types.js';
import type { Identity, WorkspaceAuth } from '../authorization.js';
import { createKeyedExecutor } from '../keyed-executor.js';
import type { MainNodeMerges } from '../main-node-merge.js';
import { prepareMainNodeHandoff, verifyMainNodeMergeProject } from '../main-node-merge-delivery.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { admin } from './access.js';
import { OperationError, sendOperation } from './operation.js';

type Gateway = Pick<WorkspaceGateway, 'requestJson' | 'readChunk' | 'uploadAttachment' | 'supportsAttachmentRequests'>;
type Access = { target: MainNodeTarget; authorize: () => Identity | null; recipientId: string };
const sessionId = z.uuid();
const candidate = z.object({
  id: sessionId, title: z.string(), cwd: z.string(), project: z.string(), preview: z.string(),
  status: z.enum(['running', 'waiting', 'completed', 'interrupted', 'failed', 'idle', 'stale']),
  updatedAt: z.number(), archived: z.boolean(), parentId: z.string().optional(),
  hasPendingApproval: z.literal(true).optional(),
}) satisfies z.ZodType<MainNodeMergeCandidate>;
const page = z.object({ sessions: z.array(candidate), hasMore: z.boolean() });
const query = z.strictObject({
  q: z.string().trim().max(200).default(''),
  offset: z.coerce.number().int().min(0).max(100000).default(0),
});
const payload = z.strictObject({ requestId: z.uuid(), sourceId: sessionId });
const root = '/api/main-node/:revision/sessions/:recipientId';

export function installMainNodeMergeRoutes(app: Express, {
  auth, target: currentTarget, gateway, merges, checkResumes, wake,
}: {
  auth: Pick<WorkspaceAuth, 'authenticate'>;
  target: () => MainNodeTarget | null;
  gateway: Gateway;
  merges: MainNodeMerges;
  checkResumes: (target: MainNodeTarget, origins: string[]) => void;
  wake: () => void;
}) {
  const run = createKeyedExecutor();
  const revisionChanged = () => new OperationError('Main Node 配置已变更，请返回任务台后重试。', 409);
  const deviceChanged = () => new OperationError('当前登录设备的管理权限已变更，请重新登录。', 403);

  function access(req: Request): Access {
    const target = currentTarget();
    if (!target || target.revision !== req.params.revision) throw revisionChanged();
    const recipient = sessionId.safeParse(req.params.recipientId);
    if (!recipient.success) throw new OperationError('接收主会话 ID 无效。', 400);
    const initial = req.identity!;
    const authorize = () => {
      const actor = auth.authenticate(req.token!);
      return actor?.sessionId === initial.sessionId && actor.user.id === initial.user.id &&
        actor.user.role === 'admin' ? actor : null;
    };
    return { target, authorize, recipientId: recipient.data };
  }

  function confirm({ target, authorize }: Access, signal: AbortSignal) {
    signal.throwIfAborted();
    const identity = authorize();
    if (!identity) throw deviceChanged();
    if (currentTarget()?.revision !== target.revision) throw revisionChanged();
    return identity;
  }

  async function readPage(scope: Access, q: string, offset: number, limit: number, signal: AbortSignal) {
    const { target, authorize } = scope;
    const params = new URLSearchParams({
      q, project: target.projectPath, archived: 'all', subagents: 'false',
      sort: 'running', pendingApprovals: 'true', offset: String(offset), limit: String(limit),
    });
    const response = await gateway.requestJson(
      target.workspaceId, authorize, 'GET', '/api/sessions?' + params, undefined, signal,
    );
    confirm(scope, signal);
    const parsed = page.safeParse(response.body);
    if (response.status !== 200 || !parsed.success)
      throw new OperationError('暂时无法读取当前项目的主会话。', response.status >= 400 ? response.status : 503);
    return parsed.data;
  }

  async function findSession(scope: Access, id: string, signal: AbortSignal) {
    // The exact ID check keeps results matched by title or message out of scope validation.
    for (let offset = 0; offset <= 100000; offset += 100) {
      const result = await readPage(scope, id, offset, 100, signal);
      const session = result.sessions.find((entry) =>
        entry.id === id && entry.cwd === scope.target.projectPath && !entry.parentId,
      );
      if (session || !result.hasMore) return session;
    }
  }

  async function endpoints(scope: Access, sourceId: string, signal: AbortSignal) {
    const [source, recipient] = await Promise.all([
      findSession(scope, sourceId, signal),
      findSession(scope, scope.recipientId, signal),
    ]);
    if (!source || !recipient)
      throw new OperationError('无法确认来源和接收会话均属于当前 Main Node 项目。', 409);
    if (recipient.archived) throw new OperationError('接收会话已归档，请恢复会话后重试。', 409);
    return source;
  }

  async function prepare(scope: Access, sourceId: string, origins: string[], signal: AbortSignal) {
    const { target, authorize } = scope;
    await verifyMainNodeMergeProject(gateway, target, authorize, signal);
    confirm(scope, signal);
    if (!gateway.supportsAttachmentRequests(target.workspaceId))
      throw new OperationError('主节点需要在线并支持会话附件，请检查连接或更新 Client 后重试。', 503);
    const source = await endpoints(scope, sourceId, signal);
    return prepareMainNodeHandoff(gateway, target, authorize, source, origins, signal);
  }

  async function discard(scope: Access, attachmentId: string) {
    // Export and upload happen before committing ownership. Clean up if a later validation fails.
    await gateway.requestJson(scope.target.workspaceId, scope.authorize,
      'DELETE', '/api/uploads/' + attachmentId, undefined, AbortSignal.timeout(5000)).catch(() => {});
  }

  app.get(root + '/merge-candidates', admin, sendOperation(async (req, signal): Promise<MainNodeMergeCandidates> => {
    const input = query.safeParse(req.query);
    if (!input.success) throw new OperationError('主会话搜索参数无效。', 400);
    const scope = access(req);
    const { target, recipientId } = scope;
    const limit = 30;
    const q = input.data.q;
    for (let offset = input.data.offset; offset <= 100000; offset += limit) {
      const result = await readPage(scope, q, offset, limit, signal);
      const ownership = merges.ownership(target);
      if (ownership.managerOf(recipientId) !== recipientId)
        throw new OperationError('当前主会话已交接，请打开实际负责会话。', 409);
      const candidates = result.sessions.filter(({ id, cwd, parentId }) =>
        id !== recipientId && cwd === target.projectPath && !parentId && ownership.managerOf(id) === id,
      );
      const nextOffset = result.hasMore && offset + limit <= 100000 ? offset + limit : null;
      if (candidates.length || nextOffset === null) return { candidates, nextOffset };
    }
    return { candidates: [], nextOffset: null };
  }));

  app.get(root + '/merges', admin, sendOperation((req, signal) => {
    const scope = access(req);
    const actor = confirm(scope, signal);
    const transfer = merges.outstanding(scope.target, scope.recipientId, actor.user.id);
    return { receipt: transfer ? merges.receipt(scope.target, transfer) : null };
  }));

  app.post(root + '/merges', admin, sendOperation(async (req, signal) => {
    const body = payload.safeParse(req.body);
    if (!body.success) throw new OperationError('主会话接手参数无效。', 400);
    const scope = access(req);
    const { target, recipientId } = scope;
    const input = { ...body.data, recipientId };
    return run(target.workspaceId, async () => {
      const actor = confirm(scope, signal);
      const replay = merges.replay(target, input, actor.user.id);
      if (replay) return merges.receipt(target, replay);
      const origins = merges.checkTransfer(target, input);
      checkResumes(target, origins);
      const attachmentId = await prepare(scope, input.sourceId, origins, signal);
      let transfer;
      try {
        await endpoints(scope, input.sourceId, signal);
        const identity = confirm(scope, signal);
        transfer = merges.commit(target, input, { identity, ip: req.ip ?? '' }, attachmentId,
          (currentOrigins) => checkResumes(target, currentOrigins),
        );
      } finally {
        if (transfer?.attachmentId !== attachmentId) await discard(scope, attachmentId);
      }
      wake();
      return merges.receipt(target, transfer);
    });
  }));

  function lookup(req: Request, scope: Access, signal: AbortSignal) {
    const requestId = sessionId.safeParse(req.params.requestId);
    if (!requestId.success) throw new OperationError('接手请求 ID 无效。', 400);
    const identity = confirm(scope, signal);
    const found = merges.find(scope.target, requestId.data, identity.user.id);
    if (found?.recipientId !== scope.recipientId) throw new OperationError('找不到此接手回执。', 404);
    return found;
  }

  app.get(root + '/merges/:requestId', admin, sendOperation((req, signal) => {
    const scope = access(req);
    return merges.receipt(scope.target, lookup(req, scope, signal));
  }));

  app.post(root + '/merges/:requestId/retry', admin, sendOperation(async (req, signal) => {
    const scope = access(req);
    const { target, recipientId } = scope;
    return run(target.workspaceId, async () => {
      const previous = lookup(req, scope, signal);
      if (previous.deliveryState !== 'failed' || merges.ownership(target).managerOf(previous.sourceId) !== recipientId)
        throw new OperationError('当前交接回执不可重投，请核对负责会话与原回执。', 409);
      const attachmentId = await prepare(scope, previous.sourceId, merges.ownership(target).lineage(previous.sourceId), signal);
      let transfer;
      try {
        const actor = confirm(scope, signal);
        transfer = merges.retry(target, previous, actor, attachmentId);
      } finally {
        if (!transfer) await discard(scope, attachmentId);
      }
      wake();
      return merges.receipt(target, transfer);
    });
  }));
}
