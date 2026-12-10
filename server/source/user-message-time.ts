import { latestActivityTimestamp, textOf } from '../normalize.js';
import type { SourceDatabases } from './databases.js';
import type { InternalSession } from './session.js';

const injectedContext = /^(?:<environment_context>[\s\S]*?<\/environment_context>|# AGENTS\.md instructions for [^\r\n]+\s+<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>)\s*/u;
const handoffPrompt = /^此 Main Node 主会话已接手来源主会话 [a-f\d-]{36} 的任务管理。\r?\n请阅读交接附件，/iu;
const goalContinuation = '请继续执行本会话当前的持续目标，并在完成后按目标规则确认结果。';

function hasUserInput(content: unknown, images = false) {
  let text = textOf(content, Infinity).trim();
  while (injectedContext.test(text)) text = text.replace(injectedContext, '');
  if (text === goalContinuation || handoffPrompt.test(text)) return false;
  if (text.startsWith('{')) {
    try {
      const header = JSON.parse(text.split('\n', 1)[0]);
      if (header?.type === 'codex_monitor.main_node_resume') return false;
    } catch {
      // A user can also send ordinary text that starts with a brace.
    }
  }
  return !!text || images;
}

type RolloutUserRecord = {
  type?: string;
  timestamp?: string;
  payload?: {
    type?: string;
    role?: string;
    thread_id?: string;
    content?: unknown;
    message?: unknown;
    images?: unknown[];
    local_images?: unknown[];
    item?: { type?: string; content?: unknown };
  };
};

export function rolloutUserMessageTime(record: unknown, sessionId: string) {
  const { type, payload, timestamp } = (record as RolloutUserRecord | null) ?? {};
  if (!payload || (payload.thread_id != null && payload.thread_id !== sessionId) || typeof timestamp !== 'string') return;
  const at = latestActivityTimestamp(Date.parse(timestamp));
  if (!at) return;
  if (type === 'response_item' && payload.type === 'message' && payload.role === 'user')
    return hasUserInput(payload.content) ? at : undefined;
  if (type !== 'event_msg') return;
  if (payload.type === 'user_message')
    return hasUserInput(payload.message, !!(payload.images?.length || payload.local_images?.length)) ? at : undefined;
  if (payload.type === 'item_completed' && typeof payload.item?.type === 'string' &&
      payload.item.type.replaceAll('_', '').toLowerCase() === 'usermessage')
    return hasUserInput(payload.item.content) ? at : undefined;
}

function readHistory(
  history: NonNullable<SourceDatabases['history']>,
  table: 'thread_items' | 'thread_realtime_items',
  columns: ReadonlySet<string>,
  sessionId: string,
) {
  const type = columns.has('item_type') ? 'item_type' :
    "CASE WHEN json_valid(item_json) THEN json_extract(item_json,'$.type') END";
  try {
    const rows = history.prepare(
      `SELECT created_at_ms, item_json FROM ${table}
       WHERE thread_id=? AND created_at_ms>0 AND created_at_ms<=8.64e15
         AND lower(replace(${type},'_',''))='usermessage' AND json_valid(item_json)
       ORDER BY created_at_ms DESC`,
    ).iterate(sessionId);
    for (const row of rows) {
      if (hasUserInput(JSON.parse(String(row.item_json))?.content)) return Number(row.created_at_ms);
    }
  } catch {
    // Older history schemas can lack the realtime table or timestamps.
  }
}

export function historyUserMessageTime(
  { history, historyColumns, realtimeColumns }: Pick<SourceDatabases, 'history' | 'historyColumns' | 'realtimeColumns'>,
  session: InternalSession,
) {
  if (!history || session.historyMode === 'legacy') return;
  // Read realtime first so that a message moving to saved history is still counted.
  return latestActivityTimestamp(
    readHistory(history, 'thread_realtime_items', realtimeColumns, session.id),
    readHistory(history, 'thread_items', historyColumns, session.id),
  );
}
