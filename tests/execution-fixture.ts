import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { projectId } from './control-fixture.js';
import { ids } from './fixture.js';

export const firstDispatch = Date.parse('2026-12-08T06:39:48.347Z');
export const originTurn = '81818181-8181-4181-8181-818181818181';
export const fixturePrompt = 'PROMPT_MUST_STAY_IN_THE_SOURCE_LOG';

export function executionEvent(
  workspaceId: string,
  options: {
    source?: string;
    target?: string;
    turn?: string;
    tool?: 'create' | 'append' | 'receipt';
    state?: 'queued' | 'succeeded' | 'unknown';
    mode?: 'create' | 'append' | 'start';
    requestId?: string;
    at?: number;
  } = {},
) {
  const {
    source = ids.modern,
    target = ids.modern,
    turn = originTurn,
    tool = 'create',
    state = 'succeeded',
    mode = tool === 'create' ? 'create' : 'append',
    requestId = randomUUID(),
    at = firstDispatch,
  } = options;
  return {
    timestamp: new Date(at).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      thread_id: source,
      turn_id: turn,
      item: {
        type: 'McpToolCall',
        server: 'codex-monitor',
        tool: `codex_monitor_${{ create: 'create_session', append: 'append_message', receipt: 'get_request_receipt' }[tool]}`,
        status: 'completed',
        arguments: {
          workspaceId,
          requestId,
          ...(tool === 'create' ? { projectId, prompt: fixturePrompt } : {}),
          ...(tool === 'append' ? { sessionId: target, prompt: fixturePrompt } : {}),
        },
        result: {
          structuredContent: {
            workspaceId,
            requestId,
            state,
            mode,
            acceptedAt: at,
            sessionId: target,
          },
        },
      },
    },
  };
}

export function executionLog(home: string, source = ids.modern) {
  return path.join(home, 'sessions', `rollout-${source}.jsonl`);
}

export function appendExecutions(home: string, source: string, ...events: unknown[]) {
  appendFileSync(
    executionLog(home, source),
    events.map((event) => JSON.stringify(event) + '\n').join(''),
  );
}

export function appendContextUsage(home: string, sessionId: string, used: number, window: number) {
  const at = Date.now();
  appendExecutions(home, sessionId, {
    type: 'event_msg',
    timestamp: new Date(at).toISOString(),
    payload: {
      type: 'token_count',
      info: { last_token_usage: { total_tokens: used }, model_context_window: window },
    },
  });
  return at;
}
