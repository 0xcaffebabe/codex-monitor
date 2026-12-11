import { stat } from 'node:fs/promises';
import {
  MAIN_NODE_OVERVIEW_MARKDOWN_LIMIT, mainNodeExecutionPreview, type MainNodeLatestActivity,
} from '../../src/control-types.js';
import { browserCompletionTitle, type TimelineEvent } from '../../src/types.js';
import { createKeyedExecutor } from '../keyed-executor.js';
import type { SourceDatabases } from './databases.js';
import { completeRolloutLines } from './rollout-lines.js';
import type { RolloutStore } from './rollouts.js';
import type { InternalSession } from './session.js';

const maxRolloutLineBytes = 8_000_000;
const maxCachedSessions = 64;

type Snapshot = {
  file: string;
  identity: string;
  size: number;
  mtime: number;
  offset: number;
  complete: boolean;
  activity?: MainNodeLatestActivity;
};

function assistantMessage(type: unknown) {
  return typeof type === 'string' && type.replaceAll('_', '').toLowerCase() === 'agentmessage';
}

function activityOf(phase: unknown, content: unknown, occurredAt: number) {
  if (phase !== 'commentary' && phase !== 'final_answer' && phase !== 'final') return;
  if (!Number.isFinite(occurredAt) || occurredAt <= 0 || occurredAt > 8.64e15) return;
  const raw =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((part) => {
              if (typeof part === 'string') return part;
              if (
                typeof part?.text === 'string' &&
                (part.type == null || part.type === 'text' || part.type === 'output_text')
              )
                return part.text;
              return '';
            })
            .join('\n')
        : '';
  if (browserCompletionTitle({ kind: 'assistant', phase, text: raw })) return;
  const text = mainNodeExecutionPreview(raw);
  if (text) return {
    text, occurredAt,
    markdown: raw.slice(0, MAIN_NODE_OVERVIEW_MARKDOWN_LIMIT).replace(/[\uD800-\uDBFF]$/u, ''),
  };
}

function plainActivity(activity?: MainNodeLatestActivity) {
  if (activity) return { text: activity.text, occurredAt: activity.occurredAt };
}

export function turnExecutionProgress(events: readonly TimelineEvent[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind !== 'assistant') continue;
    const progress = activityOf(event.phase, event.text, event.timestamp);
    if (progress) return plainActivity(progress);
  }
}

function rolloutActivity(line: string, id: string) {
  if (!line.includes('"phase"')) return;
  try {
    const record = JSON.parse(line);
    const payload = record?.payload;
    if (!payload || (payload.thread_id != null && payload.thread_id !== id)) return;
    if (
      record.type === 'response_item' &&
      payload.type === 'message' &&
      payload.role === 'assistant'
    )
      return activityOf(payload.phase, payload.content, Date.parse(record.timestamp));
    if (record.type === 'event_msg' && payload.type === 'agent_message')
      return activityOf(payload.phase, payload.message, Date.parse(record.timestamp));
    if (
      record.type === 'event_msg' &&
      payload.type === 'item_completed' &&
      assistantMessage(payload.item?.type)
    ) {
      const item = payload.item;
      return activityOf(item.phase, item.text ?? item.content, Date.parse(record.timestamp));
    }
  } catch {
    // An invalid line can be skipped while earlier complete messages remain readable.
  }
}

function latest(
  left: MainNodeLatestActivity | undefined,
  right: MainNodeLatestActivity | undefined,
) {
  return right && (!left || right.occurredAt >= left.occurredAt) ? right : left;
}

/** Projects assistant text without materializing a timeline page or its tool payloads. */
export class ExecutionActivityReader {
  private cache = new Map<string, Snapshot>();
  private readInOrder = createKeyedExecutor();

  constructor(
    private databases: Pick<SourceDatabases, 'history'>,
    private rollouts: Pick<RolloutStore, 'safeFile'>,
  ) {}

  async read(session: InternalSession, signal: AbortSignal, includeMarkdown: boolean): Promise<MainNodeLatestActivity | undefined> {
    let activity = await this.readInOrder(session.id, () =>
      this.readRollout(session, signal),
    ).catch(() => undefined);
    if (session.historyMode !== 'legacy' && !signal.aborted) {
      // Read before persistence can move a realtime item into history.
      const realtime = this.readHistory('thread_realtime_items', session.id);
      const saved = this.readHistory('thread_items', session.id);
      activity = latest(latest(activity, saved), realtime);
    }
    return includeMarkdown ? activity : plainActivity(activity);
  }

  readTurn(session: InternalSession, turnId: string) {
    if (session.historyMode === 'legacy') return;
    const realtime = this.readHistory('thread_realtime_items', session.id, turnId);
    const saved = this.readHistory('thread_items', session.id, turnId);
    return plainActivity(latest(saved, realtime));
  }

  private readHistory(table: 'thread_items' | 'thread_realtime_items', id: string, turnId?: string) {
    try {
      const rows = this.databases.history
        ?.prepare(
          `SELECT created_at_ms, item_json FROM ${table}
         WHERE thread_id=? AND created_at_ms>0 AND created_at_ms<=8.64e15
           AND CASE WHEN json_valid(item_json) THEN
             lower(replace(json_extract(item_json,'$.type'),'_',''))='agentmessage'
             AND json_extract(item_json,'$.phase') IN ('commentary','final_answer','final')
           ELSE 0 END
         ${turnId ? 'AND turn_id=?' : ''}
         ORDER BY created_at_ms DESC, rollout_ordinal DESC, item_id DESC`,
        )
        .iterate(id, ...(turnId ? [turnId] : []));
      if (!rows) return;
      for (const row of rows) {
        const item = JSON.parse(String(row.item_json));
        const activity = activityOf(
          item.phase,
          item.text ?? item.content,
          Number(row.created_at_ms),
        );
        if (activity) return activity;
      }
    } catch {
      // Older history databases may lack the realtime table. The rollout remains available.
    }
  }

  private async readRollout(session: InternalSession, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = session.id;
    const file = this.rollouts.safeFile(session.file);
    if (!file) {
      this.cache.delete(id);
      return;
    }
    const info = await stat(file);
    if (!info.isFile()) return;
    const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
    const size = info.size;
    const mtime = info.mtimeMs;
    const previous = this.cache.get(id);
    const sameFile = previous?.file === file && previous.identity === identity;
    const sameVersion = sameFile && size === previous.size && mtime === previous.mtime;
    const checkpoint = sameVersion || (sameFile && size > previous.size) ? previous : undefined;
    const snapshot: Snapshot = {
      file,
      identity,
      size,
      mtime,
      offset: checkpoint?.offset ?? 0,
      activity: checkpoint?.activity,
      complete: !!(sameVersion && checkpoint?.complete),
    };
    try {
      if (!snapshot.complete) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
        for await (const row of completeRolloutLines(
          file,
          snapshot.offset,
          size,
          maxRolloutLineBytes,
          deadline,
        )) {
          snapshot.activity = latest(snapshot.activity, rolloutActivity(row.line, id));
          snapshot.offset = row.next;
        }
        snapshot.complete = true;
      }
      return snapshot.activity;
    } finally {
      // Keep the last complete line so an interrupted scan can resume on the next poll.
      this.cache.delete(id);
      if (this.cache.size >= maxCachedSessions) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(id, snapshot);
    }
  }
}
