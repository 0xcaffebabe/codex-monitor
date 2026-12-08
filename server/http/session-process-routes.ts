import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import type { WorkspaceProcessGroup } from '../../src/types.js';
import {
  isAuthorizedDevice,
  type ControlAuthorization,
  type WorkspaceAuth,
} from '../authorization.js';
import type { CodexSource } from '../source.js';
import { validId } from '../source/session.js';
import {
  sessionProcessLimit,
  type SessionProcessAdapter,
  type SessionProcessCandidate,
  type SessionProcessIdentity,
} from '../session-processes.js';
import { admin, fail } from './access.js';

const route = '/api/sessions/:id/processes';
const workspaceRoute = '/api/sessions/process-cleanup';
export const sessionProcessSelection = z
  .object({
    revision: z.hash('sha256'),
    processes: z
      .array(
        z
          .object({
            pid: z.number().int().min(1).max(0x7fffffff),
            token: z.string().regex(/^(?:\d{17,19}|m[a-f0-9]{24})\.[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(1)
      .max(sessionProcessLimit)
      .refine((list) => new Set(list.map(({ pid }) => pid)).size === list.length),
  })
  .strict();
export const workspaceProcessSelection = z
  .object({
    groups: z
      .array(sessionProcessSelection.extend({ sessionId: z.string().refine(validId) }))
      .min(1)
      .max(sessionProcessLimit)
      .refine((groups) => {
        const pids = groups.flatMap(({ processes }) => processes.map(({ pid }) => pid));
        return (
          pids.length <= sessionProcessLimit &&
          new Set(pids).size === pids.length &&
          new Set(groups.map(({ sessionId }) => sessionId)).size === groups.length
        );
      }),
  })
  .strict();

export function installSessionProcessRoutes(
  app: Express,
  source: Pick<CodexSource, 'allowsSession' | 'detail' | 'version' | 'activity'>,
  auth: WorkspaceAuth,
  closing: AbortSignal,
  adapter: SessionProcessAdapter | undefined,
  authorization?: ControlAuthorization,
) {
  const previewKey = randomBytes(32);
  let busy = false;
  const ended = (page: NonNullable<Awaited<ReturnType<typeof source.detail>>>) =>
    ['completed', 'interrupted', 'failed'].includes(page.session.status) &&
    page.turnTiming?.finishedAt !== null &&
    !source.activity(page.session.id)?.running;
  const revisionFor = (page: NonNullable<Awaited<ReturnType<typeof source.detail>>>) =>
    createHash('sha256').update(page.session.id).update('\0').update(page.version).digest('hex');
  app.all([route, workspaceRoute], admin, async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'POST') return next();
    const id = req.params.id === undefined ? undefined : String(req.params.id);
    const single =
      req.method === 'POST' && id !== undefined ? sessionProcessSelection.safeParse(req.body) : undefined;
    const batch =
      req.method === 'POST' && id === undefined ? workspaceProcessSelection.safeParse(req.body) : undefined;
    if (
      (id !== undefined && !validId(id)) ||
      Object.keys(req.query).length ||
      single?.success === false ||
      batch?.success === false
    )
      return fail(res, 400, '进程清理参数无效');
    const selection = single ? [{ sessionId: id!, ...single.data }] : batch?.data.groups;
    if (!adapter) return fail(res, 409, '此工作空间暂不支持进程清理');
    if (busy) return fail(res, 429, '工作空间正在检查或清理进程，请稍后重试');
    const disconnected = new AbortController();
    const signal = AbortSignal.any([closing, disconnected.signal]);
    res.once('close', () => disconnected.abort());
    const identity = req.identity!;
    const authorize = () =>
      isAuthorizedDevice(auth.db, identity, authorization, () => !signal.aborted);
    const read = async (sessionId: string) => {
      const page = source.allowsSession(sessionId)
        ? await source.detail(sessionId, undefined, 1)
        : null;
      signal.throwIfAborted();
      return page;
    };
    const sign = (revision: string, pid: number, processIdentity: string) =>
      createHmac('sha256', previewKey)
        .update(
          JSON.stringify([
            identity.sessionId,
            revision,
            pid,
            processIdentity,
            ...(id ? [] : ['workspace']),
          ]),
        )
        .digest('hex');
    const preview = (revision: string, candidates: SessionProcessCandidate[]) =>
      candidates.map(({ pid, identity, name }) => ({
        pid,
        name,
        token: `${identity}.${sign(revision, pid, identity)}`,
      }));
    busy = true;
    try {
      if (!(await authorize())) return fail(res, 403, '进程清理权限已失效，请重新登录');
      res.setHeader('Cache-Control', 'no-store');
      if (!selection) {
        if (id) {
          const page = await read(id);
          if (!page) return fail(res, 404, '找不到此会话');
          if (!ended(page)) return fail(res, 409, '请等当前会话结束后再清理进程');
          const revision = revisionFor(page);
          const processes = preview(revision, await adapter.scan(signal, id));
          if (!(await authorize())) return fail(res, 403, '进程清理权限已失效，请重新登录');
          return res.json({ revision, processes });
        }
        const candidates = new Map<string, SessionProcessCandidate[]>();
        for (const candidate of await adapter.scan(signal)) {
          const group = candidates.get(candidate.sessionId);
          if (group) group.push(candidate);
          else candidates.set(candidate.sessionId, [candidate]);
        }
        const groups: WorkspaceProcessGroup[] = [];
        let remaining = sessionProcessLimit;
        let truncated = false;
        for (const [sessionId, processes] of candidates) {
          const page = await read(sessionId);
          if (!page || !ended(page)) continue;
          if (processes.length > remaining) truncated = true;
          if (!remaining) break;
          const { id, title, status, project } = page.session;
          const revision = revisionFor(page);
          const visible = processes.slice(0, remaining);
          groups.push({
            session: { id, title, status, project },
            revision,
            processes: preview(revision, visible),
          });
          remaining -= visible.length;
        }
        if (!(await authorize())) return fail(res, 403, '进程清理权限已失效，请重新登录');
        return res.json({ groups, truncated });
      }
      const versions = new Map<string, string>();
      const targets: SessionProcessIdentity[] = [];
      for (const { sessionId, revision, processes } of selection) {
        const page = await read(sessionId);
        if (!page) return fail(res, 404, '找不到此会话');
        if (!ended(page)) return fail(res, 409, '会话仍在运行，请重新扫描进程');
        if (revision !== revisionFor(page)) return fail(res, 409, '会话有更新，请重新扫描进程');
        for (const { pid, token } of processes) {
          const [processIdentity, signature] = token.split('.');
          if (
            !timingSafeEqual(
              Buffer.from(signature, 'hex'),
              Buffer.from(sign(revision, pid, processIdentity), 'hex'),
            )
          )
            return fail(res, 409, '进程列表已失效，请重新扫描进程');
          targets.push({ sessionId, pid, identity: processIdentity });
        }
        versions.set(sessionId, page.version);
      }
      if (!(await authorize())) return fail(res, 403, '进程清理权限已失效，请重新登录');
      for (const [sessionId, version] of versions) {
        if (!source.allowsSession(sessionId) || (await source.version(sessionId)) !== version)
          return fail(res, 409, '会话有更新，请重新扫描进程');
      }
      signal.throwIfAborted();
      if ([...versions.keys()].some((sessionId) => source.activity(sessionId)?.running))
        return fail(res, 409, '会话仍在运行，请重新扫描进程');
      auth.log(
        id ? 'session-process-cleanup' : 'workspace-process-cleanup',
        identity.user.username,
        req.ip || '',
      );
      const results = await adapter.stop(targets, signal);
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
