import { z } from 'zod';
import type { LarkNowActivity, LarkNowRead, LarkNowResult, LarkNowSession, Session, TimelineEvent } from '../../src/types.js';
import type { CodexSource } from '../source.js';
import { validId } from '../source/session.js';

export const nowPageSize = 6;
const activityLimit = 8;
const textLimit = 420;
const sessionId = z.string().length(36).refine(validId);
const sessionSchema = z.object({
  id: sessionId,
  title: z.string().max(120),
  project: z.string().max(80),
  status: z.enum(['running', 'waiting', 'completed', 'failed', 'interrupted', 'stale', 'idle']),
  updatedAt: z.number().finite(),
}).strict();

export const nowReadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('list'), offset: z.number().int().min(0).max(100000) }).strict(),
  z.object({ kind: z.literal('detail'), sessionId }).strict(),
]) satisfies z.ZodType<LarkNowRead>;
export const nowResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('list'), sessions: z.array(sessionSchema).max(nowPageSize), total: z.number().int().nonnegative() }).strict(),
  z.object({
    kind: z.literal('detail'),
    session: sessionSchema,
    activity: z.array(z.object({
      kind: z.enum(['user', 'assistant', 'tool', 'plan']),
      timestamp: z.number().finite(),
      text: z.string().max(textLimit),
    }).strict()).max(activityLimit),
  }).strict(),
  z.object({ kind: z.literal('missing') }).strict(),
]) satisfies z.ZodType<LarkNowResult>;

function clip(text: string, limit: number) {
  return text.length > limit ? text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
}

function summarize({ id, title, project, status, updatedAt }: Session): LarkNowSession {
  return { id, title: clip(title, 120), project: clip(project, 80), status, updatedAt };
}

function activity({ kind, timestamp, text, name, status }: TimelineEvent): LarkNowActivity | undefined {
  if (kind === 'reasoning' || kind === 'system') return;
  if (kind === 'tool') {
    const state = status?.toLowerCase().replaceAll('_', '');
    const label = state === 'completed' ? '已完成' : state === 'failed' ? '失败'
      : state === 'inprogress' || state === 'running' ? '执行中' : '';
    const tool = name && /^[\p{L}\p{N}_. -]{1,64}$/u.test(name) ? name : '工具调用';
    return { kind, timestamp, text: label ? tool + ' · ' + label : tool };
  }
  if (text.trim()) return { kind, timestamp, text: clip(text.trim(), textLimit) };
}

export async function readNowSnapshot(source: Pick<CodexSource, 'list' | 'get' | 'detail' | 'overview'>,
  request: LarkNowRead): Promise<LarkNowResult | undefined> {
  if (request.kind === 'list') {
    const page = await source.list({ status: 'running', sort: 'recent', offset: request.offset, limit: nowPageSize });
    if (page.total === 0 && !(await source.overview()).source.available) return;
    return { kind: 'list', sessions: page.sessions.map(summarize), total: page.total };
  }
  const session = await source.get(request.sessionId);
  if (!session || session.archived || session.subagent) {
    return session || (await source.overview()).source.available ? { kind: 'missing' } : undefined;
  }
  const page = await source.detail(request.sessionId, undefined, 40);
  if (!page || page.session.archived) return { kind: 'missing' };
  const recent = page.events.map(activity).filter((item) => item !== undefined)
    .sort((a, b) => a.timestamp - b.timestamp).slice(-activityLimit);
  return { kind: 'detail', session: summarize(page.session), activity: recent };
}
