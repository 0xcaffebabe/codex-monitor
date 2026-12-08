import { statSync } from 'node:fs';
import type { Session } from '../../src/types.js';
import { jsonLines } from '../jsonl.js';
import { rolloutTurnStatus, textOf } from '../normalize.js';
import type { SourceDatabases } from './databases.js';
import type { RolloutStore } from './rollouts.js';
import type { InternalSession } from './session.js';

const REPLY_LIMIT = 128 * 1024;

export type SessionCompletion = {
  key: string;
  session: Session;
  turnId: string;
  completedAt: number;
  status: 'completed' | 'failed' | 'interrupted';
  summary?: string;
};

export class CompletionReader {
  private cache = new Map<string, { version: string; events: SessionCompletion[] }>();
  constructor(
    private databases: SourceDatabases,
    private rollouts: RolloutStore,
  ) {}

  async read(sessions: InternalSession[], since: number, includeInterrupted = false) {
    const visible = new Map(
      sessions.filter((s) => !s.subagent && !s.archived).map((s) => [s.id, s]),
    );
    const events: SessionCompletion[] = [];
    const history = this.databases.history;
    if (history) {
      const rows = history
        .prepare(
          `SELECT thread_id,turn_id,completed_at,status FROM thread_turns
           WHERE status IN ('completed','failed'${includeInterrupted ? ",'interrupted'" : ''}) AND completed_at>=?
           ORDER BY completed_at,thread_id,rollout_ordinal,turn_id`,
        )
        .all(Math.floor(since / 1000));
      for (const row of rows) {
        const session = visible.get(String(row.thread_id));
        if (!session) continue;
        events.push({
          key: `${session.id}:${row.turn_id}`,
          session,
          turnId: String(row.turn_id),
          completedAt: Number(row.completed_at) * 1000,
          status: row.status as SessionCompletion['status'],
        });
      }
    }
    for (const session of visible.values()) {
      if (session.latestTurn || session.updatedAt < since - 15000) continue;
      const completions = await this.rolloutEvents(session);
      events.push(
        ...completions.filter(
          (event) =>
            event.completedAt >= since && (includeInterrupted || event.status !== 'interrupted'),
        ),
      );
    }
    return events;
  }

  async exact(session: InternalSession, turnId: string) {
    const row = this.databases.history
      ?.prepare(
        `SELECT status, completed_at FROM thread_turns
      WHERE thread_id=? AND turn_id=?`,
      )
      .get(session.id, turnId);
    if (row) {
      const status = row.status;
      if (status === 'inProgress' || status === 'in_progress')
        return { status: 'running' } as const;
      if (
        (status === 'completed' || status === 'failed' || status === 'interrupted') &&
        typeof row.completed_at === 'number'
      )
        return { status, finishedAt: row.completed_at * 1000 };
    }
    const event = (await this.rolloutEvents(session)).find((entry) => entry.turnId === turnId);
    return (
      event && {
        status: event.status,
        finishedAt: event.completedAt,
        summary: event.summary,
      }
    );
  }

  private async rolloutEvents(session: InternalSession) {
    const file = this.rollouts.safeFile(session.file);
    if (!file) return [];
    const stat = statSync(file);
    const version = `${stat.size}:${stat.mtimeMs}`;
    const cached = this.cache.get(session.id);
    if (cached?.version === version) return cached.events.map((event) => ({ ...event, session }));
    const events: SessionCompletion[] = [];
    let turnId = '';
    let summary = '';
    let ordinal = 0;
    for await (const line of jsonLines(file, 8_000_000)) {
      ordinal++;
      try {
        const record = JSON.parse(line);
        const payload = record.payload ?? {};
        if (
          record.type === 'event_msg' &&
          ['task_started', 'turn_started'].includes(payload.type)
        ) {
          turnId = String(payload.turn_id || payload.id || `legacy-${ordinal}`);
          summary = '';
        } else if (
          record.type === 'turn_context' &&
          typeof payload.turn_id === 'string' &&
          !turnId
        ) {
          turnId = payload.turn_id;
        }
        if (
          record.type === 'response_item' &&
          payload.type === 'message' &&
          payload.role === 'assistant' &&
          payload.phase !== 'commentary'
        )
          summary = textOf(payload.content, REPLY_LIMIT);
        const status = record.type === 'event_msg' ? rolloutTurnStatus(payload) : undefined;
        if (!status) continue;
        const id = String(payload.turn_id || turnId || `legacy-${ordinal}`);
        const completedAt = Date.parse(record.timestamp);
        if (Number.isFinite(completedAt))
          events.push({
            key: `${session.id}:${id}`,
            session,
            turnId: id,
            completedAt,
            status,
            ...(status === 'completed' && {
              summary: textOf(
                payload.last_agent_message ?? (turnId === id ? summary : ''),
                REPLY_LIMIT,
              ),
            }),
          });
        turnId = '';
        summary = '';
      } catch {
        /* Partial JSONL lines are retried after the file changes. */
      }
    }
    if (this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(session.id, { version, events });
    return events;
  }

  reply(event: Pick<SessionCompletion, 'session' | 'turnId' | 'summary'>) {
    if (event.summary !== undefined) return event.summary.slice(0, REPLY_LIMIT);
    const row = this.databases.history
      ?.prepare(
        `SELECT substr(json_extract(item_json,'$.text'),1,?) AS text,
              substr(json_extract(item_json,'$.content'),1,?) AS content
       FROM thread_items WHERE thread_id=? AND turn_id=?
       AND lower(replace(json_extract(item_json,'$.type'),'_',''))='agentmessage'
       AND (json_extract(item_json,'$.phase') IN ('final','final_answer') OR json_extract(item_json,'$.phase') IS NULL)
       ORDER BY rollout_ordinal DESC LIMIT 1`,
      )
      .get(REPLY_LIMIT, 1024 * 1024, event.session.id, event.turnId);
    if (typeof row?.text === 'string') return row.text;
    try {
      return textOf(JSON.parse(String(row?.content || '[]')), REPLY_LIMIT);
    } catch {
      return '';
    }
  }
}
