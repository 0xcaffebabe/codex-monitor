import { z } from 'zod';
import { MAX_UPLOAD_BYTES, attachmentSizeError } from '../../src/attachment-types.js';
import { hashToken } from '../auth.js';
import type { Identity } from '../authorization.js';
import { createKeyedExecutor } from '../keyed-executor.js';
import { mainNodeChildRoute } from '../main-node-permissions.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { turnIdSchema, turnResultSchema, type WorkspaceTurn } from '../turn-waits/protocol.js';
import type { TurnWaits } from '../turn-waits/service.js';
import type { MainNodeTasks } from '../notifications/main-node-tasks.js';
import type { McpCredentials } from './credentials.js';
import {
  createMainNodeAppendOriginResolver,
  createMainNodePermissionResolver,
  createMainNodeWaitOriginResolver,
  type McpCallOrigin,
} from './main-node-origin.js';
import {
  MAX_MCP_CALLS,
  MAX_MCP_RESULT_BYTES,
  attachment,
  mcpError,
  projectId,
  receiptDetails,
  sessionId,
  sessionStatus,
  type McpWorkspaceRequest,
  type McpWorkspaceResult,
  type McpWorkspaceError,
  type uploadFields,
} from './protocol.js';

const listedProject = z.object({ id: projectId, name: z.string() });
const listedSession = z.object({
  id: sessionId,
  title: z.string(),
  project: z.string(),
  status: sessionStatus,
  updatedAt: z.number(),
  latestTurn: z.string().nullish(),
});
const sessionPage = z.object({
  session: listedSession,
  events: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      text: z.string(),
      timestamp: z.number(),
      phase: z.string().nullish(),
    }),
  ),
  before: z.number().int().nonnegative().nullable(),
  turnTiming: z.object({ startedAt: z.number(), finishedAt: z.number().nullable() }).optional(),
});
const legacyReceipt = z.object({
  requestId: z.uuid().optional(),
  state: receiptDetails.shape.state,
  threadId: sessionId.optional(),
  turnId: turnIdSchema.optional().catch(undefined),
  turnCandidateId: turnIdSchema.optional().catch(undefined),
  mode: receiptDetails.shape.mode,
  acceptedAt: receiptDetails.shape.acceptedAt,
  queueCheckedAt: receiptDetails.shape.queueCheckedAt.catch(undefined),
  goalState: receiptDetails.shape.goalState,
  goalError: z.string().optional(),
  message: z.string().optional(),
  error: z.string().optional(),
});
type JsonResponse = Awaited<ReturnType<WorkspaceGateway['requestJson']>>;

function jsonBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

function clip(text: string, bytes: number) {
  if (text.length <= bytes && jsonBytes(text) <= bytes) return text;
  let low = 0;
  let high = Math.min(text.length, bytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonBytes(text.slice(0, middle)) <= bytes) low = middle;
    else high = middle - 1;
  }
  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/, '');
}

function summarize(session: z.infer<typeof listedSession>) {
  return {
    sessionId: session.id,
    title: clip(session.title.slice(0, 100), 220),
    project: clip(session.project.slice(0, 40), 120),
    status: session.status,
    updatedAt: session.updatedAt,
  };
}

function messagesPage(
  events: z.infer<typeof sessionPage>['events'],
  limit: number,
  next: number | null,
) {
  const visible = events.filter(
    (event): event is typeof event & { kind: 'user' | 'assistant' } =>
      (event.kind === 'user' || event.kind === 'assistant') && !!event.text,
  );
  const recent = visible.slice(-limit);
  const messages = recent.map((event) => ({
    id: event.id.slice(0, 200),
    role: event.kind,
    timestamp: event.timestamp,
    phase: event.phase?.slice(0, 50),
    text: '',
    truncated: false,
  }));
  const page = { messages, next, truncated: visible.length > limit };
  let remaining = MAX_MCP_RESULT_BYTES - jsonBytes(page);
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const text = recent[index]!.text;
    message.text = clip(text, Math.floor(remaining / (messages.length - index)));
    remaining -= jsonBytes(message.text) - 2;
    message.truncated = message.text !== text;
    page.truncated ||= message.truncated;
  }
  return page;
}

export function errorFrom({ status, body }: JsonResponse) {
  const parsed = z.object({ error: z.string() }).safeParse(body);
  const message = parsed.success ? parsed.data.error.slice(0, 500) : '工作空间暂时无法完成操作。';
  if (status === 401) return mcpError('TOKEN_REVOKED', 'MCP token 已换发或撤销。');
  if (status === 400 || status === 416) return mcpError('INVALID_ARGUMENT', message);
  if (status === 403) return mcpError('FORBIDDEN', message);
  if (status === 404) return mcpError('NOT_FOUND', message);
  if (status === 429) return mcpError('BUSY', message);
  if (status === 503) return mcpError('WORKSPACE_OFFLINE', message);
  if (status === 504) return mcpError('WORKSPACE_TIMEOUT', message);
  if (status === 409 && message.startsWith('请求 ID 已被用'))
    return mcpError('REQUEST_ID_CONFLICT', message);
  if (status === 409) return mcpError('CONFLICT', message);
  if (status === 413 && message.includes('响应')) return mcpError('RESULT_TOO_LARGE', message);
  return mcpError('OPERATION_FAILED', message);
}

function parseReceipt(requestId: string, body: unknown) {
  const parsed = legacyReceipt.safeParse(body);
  if (!parsed.success || (parsed.data.requestId && parsed.data.requestId !== requestId)) return;
  const { requestId: _receiptId, threadId, error, message, goalError, ...receipt } = parsed.data;
  // Existing Clients include the known thread in this error when starting its first turn fails.
  const knownThread = /^会话 ([a-f\d-]{36}) 已创建，但首条消息结果待确认/i.exec(error ?? '')?.[1];
  const known = sessionId.safeParse(knownThread);
  return {
    requestId,
    ...receipt,
    sessionId: threadId ?? (known.success ? known.data : undefined),
    mode: receipt.mode ?? (known.success ? ('create' as const) : undefined),
    error: error?.slice(0, 500),
    message: message?.slice(0, 500),
    goalError: goalError?.slice(0, 500),
  };
}

export function createMcpWorkspace(
  gateway: Pick<
    WorkspaceGateway,
    | 'list'
    | 'requestJson'
    | 'readChunk'
    | 'uploadAttachment'
    | 'supportsAttachmentRequests'
    | 'submitLarkReply'
    | 'startLarkSession'
    | 'larkReplyDesktopChannel'
    | 'turnWaitConnection'
  >,
  credentials: Pick<McpCredentials, 'identity' | 'reserveRequest' | 'bindDispatchSource'>,
  turnWaits: TurnWaits,
  mainNodeTarget: Parameters<typeof createMainNodePermissionResolver>[1],
  mainNodeTasks: Pick<MainNodeTasks, 'begin' | 'reject'>,
) {
  const inFlight = new Map<string, number>();
  const sendOnce = createKeyedExecutor();
  const readMainNodePermissions = createMainNodePermissionResolver(gateway, mainNodeTarget);
  const verifyMainNodeAppend = createMainNodeAppendOriginResolver(gateway, mainNodeTarget);
  const verifyManagedWait = createMainNodeWaitOriginResolver(gateway, mainNodeTarget);
  const list = () =>
    gateway
      .list(false)
      .map(({ id, name, online }) => ({ workspaceId: id, name, online, mcpTools: online }));
  const revoked = () => mcpError('TOKEN_REVOKED', 'MCP token 已换发或撤销。');

  async function withWorkspace<T>(
    workspaceId: string,
    credentialId: string,
    signal: AbortSignal,
    run: (authorize: () => Identity | null, identity: Identity) => Promise<T>,
  ): Promise<T | McpWorkspaceError> {
    const authorize = () => credentials.identity(credentialId);
    const identity = authorize();
    if (!identity) return revoked();
    const workspace = gateway.list(false).find(({ id }) => id === workspaceId);
    if (!workspace) return mcpError('NOT_FOUND', '找不到工作空间。');
    if (!workspace.online) return mcpError('WORKSPACE_OFFLINE', '工作空间已离线。');
    const count = inFlight.get(workspaceId) ?? 0;
    if (count >= MAX_MCP_CALLS) return mcpError('BUSY', '工作空间的 MCP 调用过多，请稍后重试。');
    signal.throwIfAborted();
    inFlight.set(workspaceId, count + 1);
    try {
      return await run(authorize, identity);
    } finally {
      const remaining = (inFlight.get(workspaceId) ?? 1) - 1;
      if (remaining) inFlight.set(workspaceId, remaining);
      else inFlight.delete(workspaceId);
    }
  }

  const upgrade = () =>
    mcpError('CLIENT_UPGRADE_REQUIRED', '此 Client 版本没有提供所需的附件上传或消息提交能力。');

  async function upload(
    workspaceId: string,
    credentialId: string,
    {
      contentBase64,
      type = 'application/octet-stream',
      ...input
    }: z.infer<z.ZodObject<typeof uploadFields>>,
    signal: AbortSignal,
  ) {
    return withWorkspace(workspaceId, credentialId, signal, async (authorize) => {
      if (!gateway.supportsAttachmentRequests(workspaceId)) return upgrade();
      const bytes = Buffer.from(contentBase64, 'base64');
      if (bytes.length > MAX_UPLOAD_BYTES) return mcpError('INVALID_ARGUMENT', attachmentSizeError);
      if (bytes.toString('base64') !== contentBase64)
        return mcpError('INVALID_ARGUMENT', '请提供标准 Base64 编码的文件内容。');
      const response = await gateway.uploadAttachment(
        workspaceId,
        authorize,
        { ...input, type, bytes },
        signal,
      );
      const parsed = attachment.safeParse(response.body);
      return response.status === 201 && parsed.success
        ? { attachment: parsed.data }
        : errorFrom(response);
    });
  }

  function json(
    workspaceId: string,
    credentialId: string,
    signal: AbortSignal,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    input?: object,
    requestId?: string,
  ) {
    return withWorkspace(workspaceId, credentialId, signal, async (authorize) => {
      if (
        requestId &&
        !credentials.reserveRequest(
          workspaceId,
          requestId,
          hashToken(JSON.stringify([path, input])),
        )
      )
        return mcpError('REQUEST_ID_CONFLICT', '请求 ID 已被用于其他操作或参数。');
      const response = await gateway.requestJson(
        workspaceId,
        authorize,
        method,
        path,
        input,
        signal,
      );
      if (response.status >= 200 && response.status < 300)
        return { status: response.status, data: response.body ?? null };
      if (requestId && parseReceipt(requestId, response.body))
        return { status: response.status, data: response.body };
      if (
        response.status === 409 &&
        typeof response.body === 'object' &&
        response.body &&
        'state' in response.body &&
        'requestId' in response.body
      )
        return { status: response.status, data: response.body };
      return errorFrom(response);
    });
  }

  function binary(
    workspaceId: string,
    credentialId: string,
    signal: AbortSignal,
    path: string,
    offset: number,
    length: number,
  ) {
    return withWorkspace(workspaceId, credentialId, signal, async (authorize) => {
      const result = await gateway.readChunk(workspaceId, authorize, path, offset, length, signal);
      if (result.error) return errorFrom(result.error);
      const { headers, bytes, nextOffset } = result.response;
      return {
        offset,
        nextOffset: nextOffset ?? null,
        mimeType: headers['content-type'] ?? 'application/octet-stream',
        disposition: headers['content-disposition'],
        contentBase64: bytes.toString('base64'),
      };
    });
  }

  const workspaceInfo = () =>
    gateway.list().map(({ id, ...info }) => ({
      workspaceId: id,
      ...info,
      attachmentRequests: gateway.supportsAttachmentRequests(id),
    }));

  async function call(
    workspaceId: string,
    credentialId: string,
    request: McpWorkspaceRequest,
    signal: AbortSignal,
    origin?: McpCallOrigin,
  ): Promise<McpWorkspaceResult> {
    const result = await withWorkspace<McpWorkspaceResult>(
      workspaceId,
      credentialId,
      signal,
      async (authorize, identity) => {
        const http = (method: 'GET' | 'POST', path: string, input?: object) =>
          gateway.requestJson(workspaceId, authorize, method, path, input, signal);
        const readReceipt = async (id: string) => {
          const response = await http('GET', '/api/control/requests/' + id);
          return parseReceipt(id, response.body) ?? errorFrom(response);
        };
        const { operation } = request;
        const sourceConflict = () => mcpError(
          'REQUEST_ID_CONFLICT', '请求 ID 已用于其他来源，请查询原请求回执。',
        );
        const bindSource = (id: string, verified?: WorkspaceTurn) =>
          credentials.bindDispatchSource(workspaceId, id, verified ? verified.workspaceId + '/' + verified.sessionId : '');
        const track = (id: string, verified?: WorkspaceTurn) => {
          if (!verified || gateway.turnWaitConnection(workspaceId) === 'legacy') return;
          const append = request.operation === 'appendMessage'
            ? {
                sessionId: request.sessionId,
                messageDigest: hashToken(JSON.stringify([
                  'main-node-append-v1', verified.workspaceId, verified.sessionId, verified.turnId,
                  workspaceId, request.sessionId, request.prompt, request.attachments ?? [],
                ])),
              }
            : undefined;
          // A retry after an ambiguous send can still acquire its original
          // receipt. A later validation error cannot prove that send failed.
          if (mainNodeTasks.begin(verified, { workspaceId, requestId: id }, append)) return verified;
        };
        const reject = (id: string, tracked?: WorkspaceTurn) => {
          if (tracked) mainNodeTasks.reject(tracked, { workspaceId, requestId: id });
        };
        const dispatchReceipt = (id: string, response: JsonResponse, tracked?: WorkspaceTurn) => {
          const receipt = parseReceipt(id, response.body);
          // An explicit rejection can arrive without a Client journal entry. Keep it
          // with the original dispatch even if the caller loses access before returning.
          if (receipt?.state === 'failed' ||
              (!receipt && [400, 401, 403, 404, 409, 413, 429].includes(response.status)))
            reject(id, tracked);
          return receipt;
        };
        if (operation === 'createSession' && origin && mainNodeTarget()) {
          const result = await sendOnce(workspaceId + ':' + request.requestId, async () => {
            signal.throwIfAborted();
            if (!credentials.reserveRequest(workspaceId, request.requestId, hashToken(JSON.stringify(request))))
              return mcpError('REQUEST_ID_CONFLICT', '请求 ID 已被用于其他操作或参数。');
            const previous = await readReceipt(request.requestId);
            if (!('operation' in previous)) return { operation, data: previous };
            if (previous.code !== 'NOT_FOUND') return previous;
            const inherited = await readMainNodePermissions(
              origin, { workspaceId, requestId: request.requestId }, authorize, signal,
            );
            if (inherited && 'operation' in inherited) return inherited;
            if (inherited) {
              if (!bindSource(request.requestId, inherited.origin)) return sourceConflict();
              if (request.channel === 'desktop') {
                return mcpError(
                  'MAIN_NODE_PERMISSIONS_UNSUPPORTED',
                  '桌面通道无法确认继承的权限。请使用 Monitor 通道创建子会话。',
                );
              }
              if (request.attachments?.length && !gateway.supportsAttachmentRequests(workspaceId)) return upgrade();
              turnWaits.begin({ workspaceId, requestId: request.requestId });
              const tracked = track(request.requestId, inherited.origin);
              const response = await http('POST', mainNodeChildRoute, {
                requestId: request.requestId,
                projectId: request.projectId,
                prompt: request.prompt,
                model: request.model,
                thinking: request.thinking,
                attachments: request.attachments,
                asGoal: request.asGoal,
                literal: true,
                inheritedPermissions: inherited.permissions,
              });
              const receipt = dispatchReceipt(request.requestId, response, tracked);
              if (receipt) return { operation, data: receipt };
              if (response.status === 404)
                return mcpError('CLIENT_UPGRADE_REQUIRED', '目标 Client 版本需要更新才能应用继承的权限。');
              return errorFrom(response);
            }
          });
          if (result) return result;
        }
        switch (operation) {
          case 'listProjects': {
            const response = await http('GET', '/api/control');
            const projects = z
              .object({
                available: z.literal(true),
                projects: z.array(listedProject),
              })
              .safeParse(response.body);
            if (response.status !== 200 || !projects.success) return errorFrom(response);
            const { offset, limit } = request;
            const all = projects.data.projects;
            return {
              operation,
              data: {
                projects: all
                  .slice(offset, offset + limit)
                  .map(({ id, name }) => ({ projectId: id, name: name.slice(0, 80) })),
                next:
                  offset + limit < all.length && offset + limit <= 100000 ? offset + limit : null,
              },
            };
          }
          case 'listSessions': {
            const { offset, limit, operation: _operation, sort = 'recent', ...filters } = request;
            const query = new URLSearchParams({
              offset: String(offset),
              limit: String(limit),
              sort,
            });
            for (const [key, value] of Object.entries(filters))
              if (value !== undefined) query.set(key, String(value));
            const response = await http('GET', '/api/sessions?' + query);
            const parsed = z
              .object({ sessions: z.array(listedSession), hasMore: z.boolean() })
              .safeParse(response.body);
            if (response.status !== 200 || !parsed.success) return errorFrom(response);
            return {
              operation,
              data: {
                sessions: parsed.data.sessions.map(summarize),
                next: parsed.data.hasMore && offset + limit <= 100000 ? offset + limit : null,
              },
            };
          }
          case 'getSession':
          case 'readMessages': {
            const query = new URLSearchParams({
              limit: String(operation === 'getSession' ? 1 : request.limit),
            });
            if (operation === 'readMessages' && request.before !== undefined)
              query.set('before', String(request.before));
            const response = await http('GET', '/api/sessions/' + request.sessionId + '?' + query);
            if (response.status === 202 && operation === 'getSession')
              return { operation, data: { state: 'syncing', sessionId: request.sessionId } };
            if (response.status === 202 && operation === 'readMessages')
              return {
                operation,
                data: { state: 'syncing', messages: [], next: null, truncated: false },
              };
            const parsed = sessionPage.safeParse(response.body);
            if (response.status !== 200 || !parsed.success) return errorFrom(response);
            const page = parsed.data;
            if (operation === 'readMessages')
              return { operation, data: messagesPage(page.events, request.limit, page.before) };
            return {
              operation,
              data: {
                state: 'available',
                ...summarize(page.session),
                latestTurnId: page.session.latestTurn?.slice(0, 100),
                turnTiming: page.turnTiming,
              },
            };
          }
          case 'getReceipt': {
            const receipt = await readReceipt(request.requestId);
            return 'operation' in receipt ? receipt : { operation, data: receipt };
          }
          case 'createSession':
          case 'appendMessage': {
            const submit = async (): Promise<McpWorkspaceResult> => {
              const { requestId, prompt, attachments, model, thinking, permissionMode, channel } =
                request;
              const extended = !!(
                attachments?.length ||
                model ||
                permissionMode ||
                channel ||
                (operation === 'createSession' && request.asGoal)
              );
              if (extended && !gateway.supportsAttachmentRequests(workspaceId)) return upgrade();
              if (
                !credentials.reserveRequest(
                  workspaceId,
                  requestId,
                  hashToken(JSON.stringify(request)),
                )
              )
                return mcpError('REQUEST_ID_CONFLICT', '请求 ID 已被用于其他操作或参数。');
              let appendOrigin: WorkspaceTurn | undefined;
              if (operation === 'appendMessage' && (extended || origin)) {
                const previous = await readReceipt(requestId);
                if (!('operation' in previous)) return { operation, data: previous };
                if (previous.code !== 'NOT_FOUND') return previous;
                if (origin)
                  appendOrigin = await verifyMainNodeAppend(origin, { workspaceId, requestId, sessionId: request.sessionId }, authorize, signal);
              }
              if (!authorize()) return revoked();
              if (!bindSource(requestId, appendOrigin)) return sourceConflict();
              turnWaits.begin({ workspaceId, requestId }, operation === 'appendMessage' ? request.sessionId : undefined);
              const settings = {
                ...(attachments?.length && { attachments }),
                model,
                thinking,
                permissionMode,
                ...(channel === 'desktop' && { channel }),
              };
              if (operation === 'createSession' && (extended || !/^\/goal(?:\s|$)/.test(prompt))) {
                const response = await http('POST', '/api/sessions', {
                  requestId,
                  prompt,
                  projectId: request.projectId,
                  ...settings,
                  ...(extended && { literal: true, asGoal: request.asGoal }),
                });
                const data = parseReceipt(requestId, response.body);
                return data ? { operation, data } : errorFrom(response);
              }
              if (operation === 'appendMessage' && extended) {
                const tracked = track(requestId, appendOrigin);
                const response = await http(
                  'POST',
                  '/api/sessions/' + request.sessionId + '/messages',
                  {
                    requestId,
                    prompt,
                    literal: true,
                    ...settings,
                    ...(!channel && !permissionMode && !appendOrigin && { channel: 'auto' }),
                    ...(request.nextTurn && { nextTurn: true }),
                  },
                );
                const data = dispatchReceipt(requestId, response, tracked);
                return data ? { operation, data } : errorFrom(response);
              }

              // The existing notification reply route sends text literally and supports waiting for the next turn.
              const submission = {
                workspaceId,
                userId: identity.user.id,
                requestId,
                prompt,
                attachments: [],
              };
              const desktop =
                operation === 'appendMessage' && !appendOrigin &&
                (await gateway.larkReplyDesktopChannel(workspaceId, request.sessionId, signal));
              signal.throwIfAborted();
              if (!authorize()) return revoked();
              const tracked = track(requestId, appendOrigin);
              const reply =
                operation === 'createSession'
                  ? await gateway.startLarkSession(
                      { ...submission, projectId: request.projectId },
                      signal,
                    )
                  : await gateway.submitLarkReply(
                      {
                        ...submission,
                        sessionId: request.sessionId,
                        nextTurn: request.nextTurn,
                        requireNextTurn: request.nextTurn ? true : undefined,
                        ...(desktop && { channel: 'desktop' }),
                      },
                      signal,
                    );
              if (
                reply.result === 'upgrade' &&
                operation === 'appendMessage' &&
                !request.nextTurn &&
                !prompt.startsWith('/')
              ) {
                const response = await http(
                  'POST',
                  '/api/sessions/' + request.sessionId + '/messages',
                  { requestId, prompt },
                );
                const data = dispatchReceipt(requestId, response, tracked);
                return data ? { operation, data } : errorFrom(response);
              }
              if (reply.result === 'upgrade') {
                reject(requestId, tracked);
                return mcpError(
                  'CLIENT_UPGRADE_REQUIRED',
                  '此 Client 版本没有提供所需的消息提交能力。',
                );
              }
              if (reply.result === 'offline')
                return mcpError('WORKSPACE_OFFLINE', '工作空间已离线。');
              if (reply.result === 'busy') {
                reject(requestId, tracked);
                return mcpError('BUSY', '工作空间正在处理其他请求。');
              }
              let receipt: Awaited<ReturnType<typeof readReceipt>> | undefined;
              try {
                receipt = await readReceipt(requestId);
              } finally {
                if ((!receipt || 'operation' in receipt) &&
                    (reply.result === 'failed' || reply.result === 'unavailable'))
                  reject(requestId, tracked);
              }
              if (!('operation' in receipt)) return { operation, data: receipt };
              if (!authorize()) return revoked();
              if (reply.result === 'unavailable')
                return mcpError('NOT_FOUND', '找不到可操作的会话或项目。');
              const state =
                reply.result === 'sent'
                  ? 'succeeded'
                  : reply.result === 'queued'
                    ? 'queued'
                    : reply.result === 'unknown'
                      ? 'unknown'
                      : 'failed';
              const id =
                operation === 'appendMessage'
                  ? request.sessionId
                  : 'sessionId' in reply
                    ? sessionId.safeParse(reply.sessionId).data
                    : undefined;
              return { operation, data: { requestId, state, sessionId: id, error: reply.error } };
            };
            return operation === 'appendMessage'
              ? sendOnce(workspaceId + ':' + request.requestId, submit)
              : submit();
          }
        }
        return mcpError('OPERATION_FAILED', '工作空间操作无效。');
      },
    );
    if (result.operation !== 'createSession' && result.operation !== 'appendMessage' && result.operation !== 'getReceipt')
      return result;
    const { turnCandidateId, ...data } = result.data as typeof result.data & { turnCandidateId?: string };
    if (!signal.aborted && credentials.identity(credentialId)) {
      const target = { workspaceId, requestId: data.requestId };
      // Old receipts can be recovered only if they describe a message delivery.
      if (result.operation !== 'getReceipt' ||
        (
        data.mode === 'create' || data.mode === 'start' || data.mode === 'append'
        )) turnWaits.begin(target);
      if (turnWaits.recordDelivery(workspaceId, { ...data, turnCandidateId })) turnWaits.publish(workspaceId);
      data.turnId ??= turnWaits.snapshot(target).turnId;
    }
    return { ...result, data };
  }

  async function readTurn(
    workspaceId: string, credentialId: string, sessionId: string, turnId: string,
    signal: AbortSignal, includeReply = true,
  ) {
    return withWorkspace(workspaceId, credentialId, signal, async (authorize) => {
      if (gateway.turnWaitConnection(workspaceId) !== 'online')
        return mcpError('CLIENT_UPGRADE_REQUIRED', '此 Client 版本未提供精确轮次读取。');
      const response = await gateway.requestJson(
        workspaceId, authorize, 'GET',
        `/api/sessions/${sessionId}/turns/${turnId}?reply=${includeReply}`,
        undefined, signal,
      );
      if (response.status === 202) return { state: 'syncing' as const };
      const parsed = turnResultSchema.safeParse(response.body);
      if (response.status !== 200 || !parsed.success) return errorFrom(response);
      const data = parsed.data;
      const reply = data.reply === undefined ? undefined : clip(data.reply, MAX_MCP_RESULT_BYTES - 1024);
      return {
        state: 'available' as const,
        ...data,
        reply,
        truncated: reply === undefined ? undefined : data.truncated || reply !== data.reply,
      };
    });
  }

  return { list, call, upload, json, binary, workspaceInfo, readTurn, verifyManagedWait };
}
