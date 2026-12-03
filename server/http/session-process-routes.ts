import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import {
  isAuthorizedDevice,
  type ControlAuthorization,
  type WorkspaceAuth,
} from '../authorization.js';
import type { CodexSource } from '../source.js';
import { validId } from '../source/session.js';
import {
  sessionProcessLimit,
  supportsProcessCleanup,
  windowsSessionProcesses,
} from '../windows-session-processes.js';
import { admin, fail } from './access.js';

const route = '/api/sessions/:id/processes';
const cleanup = z
  .object({
    revision: z.hash('sha256'),
    processes: z
      .array(
        z
          .object({
            pid: z.number().int().min(1).max(0x7fffffff),
            token: z.string().regex(/^\d{17,19}\.[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(1)
      .max(sessionProcessLimit)
      .refine((list) => new Set(list.map(({ pid }) => pid)).size === list.length),
  })
  .strict();

export function installSessionProcessRoutes(
  app: Express,
  source: Pick<CodexSource, 'allowsSession' | 'detail' | 'version' | 'activity'>,
  auth: WorkspaceAuth,
  closing: AbortSignal,
  authorization?: ControlAuthorization,
) {
  const previewKey = randomBytes(32);
  let busy = false;
  app.all(route, admin, async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'POST') return next();
    const id = String(req.params.id);
    const selection = req.method === 'POST' ? cleanup.safeParse(req.body) : undefined;
    if (!validId(id) || Object.keys(req.query).length || selection?.success === false)
      return fail(res, 400, '进程清理参数无效');
    if (!supportsProcessCleanup) return fail(res, 409, '此工作空间暂不支持进程清理');
    if (busy) return fail(res, 429, '工作空间正在检查或清理进程，请稍后重试');
    const disconnected = new AbortController();
    const signal = AbortSignal.any([closing, disconnected.signal]);
    res.once('close', () => disconnected.abort());
    const identity = req.identity!;
    const authorize = () =>
      isAuthorizedDevice(auth.db, identity, authorization, () => !signal.aborted);
    busy = true;
    try {
      if (!(await authorize())) return fail(res, 403, '进程清理权限已失效，请重新登录');
      const page = source.allowsSession(id) ? await source.detail(id, undefined, 1) : null;
      signal.throwIfAborted();
      if (!page) return fail(res, 404, '找不到此会话');
      if (
        !['completed', 'interrupted', 'failed'].includes(page.session.status) ||
        page.turnTiming?.finishedAt === null ||
        source.activity(id)?.running
      )
        return fail(res, 409, '请等当前会话结束后再清理进程');
      const revision = createHash('sha256')
        .update(id)
        .update('\0')
        .update(page.version)
        .digest('hex');
      const sign = (pid: number, startedAt: string) =>
        createHmac('sha256', previewKey)
          .update(JSON.stringify([identity.sessionId, revision, pid, startedAt]))
          .digest('hex');
      res.setHeader('Cache-Control', 'no-store');
      if (!selection) {
        const processes = (await windowsSessionProcesses(id, signal)).map(
          ({ pid, startedAt, name }) => ({
            pid,
            name,
            token: `${startedAt}.${sign(pid, startedAt)}`,
          }),
        );
        if (await authorize()) return res.json({ revision, processes });
        return fail(res, 403, '进程清理权限已失效，请重新登录');
      }
      if (selection.data.revision !== revision) return fail(res, 409, '会话有更新，请重新扫描进程');
      const targets = [];
      for (const { pid, token } of selection.data.processes) {
        const [startedAt, signature] = token.split('.');
        if (
          !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(pid, startedAt), 'hex'))
        )
          return fail(res, 409, '进程列表已失效，请重新扫描进程');
        targets.push({ pid, startedAt });
      }
      if (!(await authorize())) return fail(res, 403, '进程清理权限已失效，请重新登录');
      if (!source.allowsSession(id) || (await source.version(id)) !== page.version)
        return fail(res, 409, '会话有更新，请重新扫描进程');
      signal.throwIfAborted();
      if (source.activity(id)?.running) return fail(res, 409, '请等当前会话结束后再清理进程');
      auth.log('session-process-cleanup', identity.user.username, req.ip || '');
      const results = await windowsSessionProcesses(id, signal, targets);
      return res.json({ results });
    } catch {
      if (signal.aborted) {
        if (!res.destroyed) return fail(res, 503, '工作空间正在关闭');
        return;
      }
      if (!selection) return fail(res, 503, '无法扫描会话进程，请稍后重试');
      return fail(res, 503, '无法确认清理结果，请重新扫描进程');
    } finally {
      busy = false;
    }
  });
}
