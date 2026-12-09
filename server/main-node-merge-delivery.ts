import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MAX_UPLOAD_BYTES } from '../src/attachment-types.js';
import type { MainNodeTarget } from '../src/control-types.js';
import type { Session } from '../src/types.js';
import { OperationError } from './http/operation.js';
import { logger } from './logger.js';
import type { MainNodeMerges } from './main-node-merge.js';
import { selectMainNodeProject } from './main-node.js';
import type { WorkspaceGateway } from './workspaces/gateway.js';

type Gateway = Pick<WorkspaceGateway, 'requestJson' | 'readChunk' | 'uploadAttachment'>;
type Grant = Parameters<Gateway['requestJson']>[1];
type Delivery = ReturnType<MainNodeMerges['due']>[number];

const attachment = z.object({ id: z.uuid() });
const receipt = z.object({
  requestId: z.uuid(), threadId: z.uuid().optional(),
  state: z.enum(['pending', 'queued', 'succeeded', 'failed', 'cancelled', 'unknown']),
  error: z.string().optional(),
});
const historyExcerpt = z.object({
  events: z.array(z.object({ kind: z.string(), text: z.string() })),
});

export async function verifyMainNodeMergeProject(gateway: Pick<Gateway, 'requestJson'>,
  target: MainNodeTarget, authorize: Grant, signal: AbortSignal,
) {
  const catalog = await gateway.requestJson(target.workspaceId, authorize, 'GET', '/api/control', undefined, signal);
  signal.throwIfAborted();
  const { project, status } = selectMainNodeProject(catalog, target.projectId);
  if (project?.path !== target.projectPath)
    throw new OperationError('无法确认当前 Main Node 项目，检查项目设置与工作空间连接后重试。', status === 200 ? 409 : status);
}

export async function prepareMainNodeHandoff(gateway: Gateway, target: MainNodeTarget, authorize: Grant,
  source: Pick<Session, 'id' | 'title'>, origins: string[], signal: AbortSignal,
) {
  const path = '/api/sessions/' + source.id;
  const header = Buffer.from([
    '# Main Node 主会话交接',
    '',
    '来源标题：' + source.title,
    '来源会话 ID：' + source.id,
    ...origins.filter((id) => id !== source.id).map((id) => '上游来源会话 ID：' + id),
    '',
  ].join('\n') + '\n');
  const available = MAX_UPLOAD_BYTES - header.length;
  if (available <= 0) throw new OperationError('来源会话列表超过单附件上限。', 413);
  const exported = await gateway.readChunk(target.workspaceId, authorize, path + '/export', 0, available, signal);
  signal.throwIfAborted();
  if (exported.error)
    throw new OperationError('暂时无法导出来源会话，请确认会话可读后重试。', exported.error.status);
  const { bytes, nextOffset } = exported.response;
  let record = bytes;
  if (nextOffset !== undefined) {
    const recent = await gateway.requestJson(target.workspaceId, authorize, 'GET', path + '?limit=10', undefined, signal);
    signal.throwIfAborted();
    const parsed = historyExcerpt.safeParse(recent.body);
    if (recent.status !== 200 || !parsed.success)
      throw new OperationError('无法读取超长来源会话的近期记录，请确认会话可读后重试。', 503);
    record = Buffer.from([
      '> 完整导出超过单附件上限。下文包含记录开头及近期对话，请在任务台用来源会话 ID 查阅完整历史。',
      '',
      bytes.subarray(0, 8000).toString('utf8'),
      '',
      '## 近期对话',
      ...parsed.data.events.filter(({ kind }) => kind === 'user' || kind === 'assistant')
        .map(({ kind, text }) => (kind === 'user' ? '用户' : 'Codex') + '：' + text.slice(0, 5000)),
    ].join('\n\n'));
  }
  if (header.length + record.length > MAX_UPLOAD_BYTES)
    throw new OperationError('来源会话记录超过单附件上限。', 413);
  const uploaded = await gateway.uploadAttachment(target.workspaceId, authorize, {
    requestId: randomUUID(),
    name: 'Main-Node-交接-' + source.id + '.md',
    type: 'text/markdown',
    bytes: Buffer.concat([header, record]),
  }, signal);
  const parsed = attachment.safeParse(uploaded.body);
  if (uploaded.status !== 201 || !parsed.success)
    throw new OperationError('暂时无法上传交接记录，请检查工作空间连接后重试。', uploaded.status >= 400 ? uploaded.status : 502);
  return parsed.data.id;
}

function handoffPrompt(sourceId: string) {
  return [
    '此 Main Node 主会话已接手来源主会话 ' + sourceId + ' 的任务管理。',
    '请阅读交接附件，核对用户目标、已确认的约束和决定、已完成的工作、正在运行的子会话和待办事项，然后从尚未完成的下一步继续。',
    '子会话仍在原位置执行。请沿用原工作空间、会话、请求及轮次核对回执、待审批和待答复。续跑回执不明时先查询，避免重复派发。',
    '来源主会话可能仍在运行。先确认来源和子会话的最新进展及分工，再操作共享资源。可在 Main Node 任务台按来源会话 ID 查阅完整历史。',
  ].join('\n');
}

/** Admits the durable handoff into the existing Client message queue. */
export class MainNodeHandoffs {
  private readonly shutdown = new AbortController();
  private readonly timer;
  private work?: Promise<void>;

  constructor(private readonly merges: MainNodeMerges,
    private readonly target: () => MainNodeTarget | null,
    private readonly gateway: Pick<Gateway, 'requestJson'>, pollMs: number,
  ) {
    this.timer = setInterval(() => this.wake(), pollMs);
    this.timer.unref();
    this.wake();
  }

  wake() {
    if (this.work || this.shutdown.signal.aborted) return;
    const target = this.target();
    if (!target) return;
    const due = this.merges.due(target);
    if (!due.length) return;
    this.work = Promise.allSettled(due.map((delivery) => this.deliver(target, delivery))).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected' && !this.shutdown.signal.aborted)
          logger.warn('Main Node 交接暂时无法投递：', result.reason instanceof Error ? result.reason.message : String(result.reason));
      }
    }).finally(() => { this.work = undefined; });
  }

  private async deliver(target: MainNodeTarget, delivery: Delivery) {
    const { deliveryId, recipientId, deliveryState, attempted } = delivery;
    const authorize = () => this.merges.activeActor(delivery);
    if (!authorize()) {
      this.merges.record(delivery, attempted ? 'unknown' : 'failed', '交接操作者的登录已失效。请重新登录并核对原回执。');
      return;
    }
    const { workspaceId, revision } = target;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(12000)]);
    const settled = () => signal.aborted || this.target()?.revision !== revision;
    let response = await this.gateway.requestJson(
      workspaceId, authorize, 'GET', '/api/control/requests/' + deliveryId, undefined, signal,
    );
    let submitted = !!attempted;
    if (settled()) return;
    if (response.status === 404) {
      if (deliveryState === 'queued') {
        this.merges.record(delivery, 'unknown', '原排队回执暂不可查。请核对接收会话中的消息。');
        return;
      }
      try {
        await verifyMainNodeMergeProject(this.gateway, target, authorize, signal);
      } catch (error) {
        if (settled() || !(error instanceof OperationError)) return;
        if (error.status === 409 || error.status === 401 || error.status === 403)
          this.merges.record(delivery, attempted ? 'unknown' : 'failed', error.message);
        return;
      }
      if (settled()) return;
      const destination = await this.gateway.requestJson(workspaceId, authorize,
        'GET', '/api/sessions/' + recipientId + '?limit=1', undefined, signal);
      if (settled()) return;
      const session = z.object({
        session: z.object({ id: z.uuid(), cwd: z.string(), archived: z.boolean(), parentId: z.string().optional() }),
      }).safeParse(destination.body).data?.session;
      if (destination.status === 404 || (destination.status === 200 &&
          (session?.id !== recipientId || session.cwd !== target.projectPath || session.archived || session.parentId))) {
        this.merges.record(delivery, attempted ? 'unknown' : 'failed', '接收会话已归档、移除或变更项目。请确认会话后核对原回执。');
        return;
      }
      if (destination.status !== 200) return;
      if (settled() || !authorize() || !this.merges.markAttempted(delivery)) return;
      submitted = true;
      response = await this.gateway.requestJson(
        workspaceId, authorize, 'POST', '/api/sessions/' + recipientId + '/messages',
        { requestId: deliveryId, prompt: handoffPrompt(delivery.sourceId), attachments: [delivery.attachmentId], nextTurn: true },
        signal,
      );
      if (settled()) return;
      if ([400, 403, 404, 409].includes(response.status) && !receipt.safeParse(response.body).success) {
        const error = z.object({ error: z.string() }).safeParse(response.body).data?.error;
        this.merges.record(delivery, attempted ? 'unknown' : 'failed', error ?? '接收会话拒绝交接消息。');
        return;
      }
    }
    const parsed = receipt.safeParse(response.body);
    if (!parsed.success) {
      if (!authorize())
        this.merges.record(delivery, submitted ? 'unknown' : 'failed', '交接操作者的登录已失效。请重新登录并核对原回执。');
      else this.merges.record(delivery, deliveryState);
      return;
    }
    const data = parsed.data;
    if (data.requestId !== deliveryId || (data.threadId && data.threadId !== recipientId) ||
      (data.state === 'succeeded' && data.threadId !== recipientId)) {
      this.merges.record(delivery, 'unknown', '交接回执与接收会话不一致，请核对原请求。');
      return;
    }
    const state = data.state === 'pending' ? 'queued' : data.state === 'cancelled' ? 'failed' : data.state;
    this.merges.record(delivery, state, data.error);
  }

  close() {
    this.shutdown.abort();
    clearInterval(this.timer);
    return this.work;
  }
}
