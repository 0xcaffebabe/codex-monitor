import type { Express, Request } from 'express';
import { z } from 'zod';
import type { CompletionNotification } from '../../src/types.js';
import type { NotificationService } from '../notifications/service.js';
import { notificationConfigured } from '../notifications/store.js';
import { admin, fail } from './access.js';
import { OperationError, sendOperation, type OperationActor } from './operation.js';
import type { WorkspaceAuth } from '../authorization.js';

const publicUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (!value) return true;
    try {
      const url = new URL(value);
      return (
        ['https:', 'http:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  });
const alias = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{0,15}$/);
const larkStart = z.object({
  defaultAlias: z.union([z.literal(''), alias]),
  targets: z.array(z.object({
    alias,
    workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    projectId: z.uuid(),
    projectName: z.string().trim().min(1).max(500).optional(),
  }).strict()).max(20),
}).strict().refine(({ defaultAlias, targets }) =>
  new Set(targets.map((target) => target.alias)).size === targets.length &&
  (!targets.length ? !defaultAlias : targets.some((target) => target.alias === defaultAlias)));

export const notificationSettings = z
  .object({
    enabled: z.boolean(),
    provider: z.literal('lark'),
    completionMode: z.enum(['watched', 'all']).optional(),
    appRegion: z.enum(['lark', 'feishu']).optional(),
    appId: z.string().trim().regex(/^(?:cli_[A-Za-z0-9]{1,100})?$/).optional(),
    appSecret: z.string().trim().max(256).optional(),
    replyOpenIds: z.array(z.string().trim().regex(/^ou_[A-Za-z0-9_-]{1,100}$/)).max(50)
      .transform((ids) => [...new Set(ids)]).optional(),
    larkStart: larkStart.optional(),
    publicUrl,
  })
  .strict();

export const notificationDismissal = z
  .object({
    generation: z.uuid(),
    ids: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(50),
    markRead: z.literal(true).optional(),
  })
  .strict()
  .refine(({ ids, markRead }) => !markRead || ids.length === 1);

export const notificationWatch = z.strictObject({
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  watched: z.boolean(),
});

export function installNotificationRoutes(
  app: Express,
  auth: WorkspaceAuth,
  notifications: NotificationService,
  markRead: (notice: CompletionNotification) => Promise<void>,
  authorized?: (req: Request) => Promise<boolean>,
) {
  const streams = new Map<string, number>();
  let streamCount = 0;
  const actions = {
    snapshot: () => notifications.completions.snapshot(),
    state: () => notifications.state(),
    watches: () => ({ watches: notifications.store.watches() }),
    dismiss(raw: unknown) {
      const parsed = notificationDismissal.safeParse(raw);
      if (!parsed.success) throw new OperationError('通知关闭请求无效，请刷新后重试', 400);
      // Dismiss only IDs the caller observed. A concurrent new completion survives “close all”.
      const { generation, ids, markRead: shouldMarkRead } = parsed.data;
      const target = shouldMarkRead
        ? notifications.completions.snapshot().notifications.find((notice) => notice.id === ids[0])
        : undefined;
      const result = notifications.completions.dismiss(generation, ids);
      if (!result) throw new OperationError('服务已重启，通知列表已更新，请刷新后重试', 409);
      if (target) void markRead(target).catch(() => {});
      return result;
    },
    setWatch(raw: unknown) {
      const parsed = notificationWatch.safeParse(raw);
      if (!parsed.success) throw new OperationError('关注操作无效', 400);
      const { workspaceId, sessionId, watched } = parsed.data;
      if (!notifications.store.watch(workspaceId, sessionId, watched))
        throw new OperationError('已达到关注上限，请先取消不再跟进的会话', 409);
      return { watches: notifications.store.watches() };
    },
    async configure(raw: unknown, actor: OperationActor, allowed: () => boolean | Promise<boolean>) {
      const parsed = notificationSettings.safeParse(raw);
      if (!parsed.success) throw new OperationError('请检查飞书/Lark 通知配置、授权 Open ID 和会话目标。简称须唯一，并选定一个默认目标。', 400);
      const config = { ...notifications.store.config(), ...parsed.data };
      if (config.enabled && !notificationConfigured(config))
        throw new OperationError('启用私聊通知前请填写 App ID、App Secret 和接收人的 Open ID', 400);
      try {
        const result = await notifications.configure(parsed.data, allowed, actor.identity.user.id);
        auth.log('notifications_updated', actor.identity.user.username, actor.ip);
        return result;
      } catch {
        throw new OperationError('通知配置保存失败，请刷新确认权限与数据源后重试', 409);
      }
    },
    async test(actor: OperationActor) {
      if (!notificationConfigured(notifications.store.config()))
        throw new OperationError('请先保存私聊通知配置', 400);
      const task = notifications.test();
      if (!task) throw new OperationError('测试发送过于频繁，请 5 秒后重试', 429, 5);
      const delivery = await task;
      auth.log('notifications_tested', actor.identity.user.username, actor.ip);
      if (delivery.status !== 'sent') throw new OperationError(delivery.error || '测试发送失败', 502);
      // Return the same public state as the settings endpoint.
      return { ok: true, ...notifications.state() };
    },
  };
  // All authenticated readers can already read sessions in every registered workspace.
  app.get('/api/notifications/completions', (_req, res) => {
    res.json(notifications.completions.snapshot());
  });
  app.get('/api/notifications/completions/stream', (req, res) => {
    const sessionId = req.identity!.sessionId;
    const count = streams.get(sessionId) ?? 0;
    if (streamCount >= 50 || count >= 5)
      return fail(res, 429, '通知实时连接数量已达上限');
    streams.set(sessionId, count + 1);
    streamCount++;
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const send = (event: string, data: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.writableNeedDrain) {
        res.destroy();
        return;
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const authorized = () => {
      if (res.destroyed || res.writableEnded) return false;
      if (auth.authenticate(req.token!)) return true;
      send('unauthorized', {});
      res.end();
      return false;
    };
    const unsubscribe = notifications.completions.subscribe((snapshot) => {
      if (!snapshot) res.end();
      else if (authorized()) send('snapshot', snapshot);
    });
    const heartbeat = setInterval(() => {
      if (authorized()) send('heartbeat', {});
    }, 15000);
    heartbeat.unref();
    res.once('close', () => {
      streamCount--;
      const remaining = streams.get(sessionId)! - 1;
      if (remaining) streams.set(sessionId, remaining);
      else streams.delete(sessionId);
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
  app.post('/api/notifications/completions/dismiss', sendOperation((req) => actions.dismiss(req.body)));
  app.get('/api/notifications', admin, sendOperation(actions.state));
  app.get('/api/notifications/watches', admin, sendOperation(actions.watches));
  app.put('/api/notifications/watches', admin, sendOperation((req) => actions.setWatch(req.body)));
  app.put('/api/notifications', admin, sendOperation((req) =>
    actions.configure(req.body, { identity: req.identity!, ip: req.ip ?? '' },
      () => authorized ? authorized(req) : auth.authenticate(req.token!)?.user.role === 'admin',
    ),
  ));
  app.post('/api/notifications/test', admin, sendOperation((req) =>
    actions.test({ identity: req.identity!, ip: req.ip ?? '' }),
  ));
  return actions;
}
