import type { RecentSessionDetail, SessionReconnect } from '../../src/types.js';
import type { CodexSource } from '../source.js';
import {
  jsonBytes, recentSessionDetail, reportableEvent, RECENT_SESSION_BYTES,
  RECENT_SESSION_ROWS, RECENT_SESSION_WINDOW_MS, RECENT_WORKSPACE_BYTES, RECENT_WORKSPACE_SESSIONS,
} from '../transport/recent-sessions.js';

function recentWindow(detail: RecentSessionDetail, since: number, budget: number) {
  const { page, rows } = detail;
  const live = detail.live.filter((event) => (event.lastActivityAt ?? event.timestamp) >= since);
  // A live-only event has no history cursor to recover it through.
  if (!live.every(reportableEvent)) return;
  let bytes = jsonBytes({ page, rows: [], live }) + 16; // Include room for the new cursor.
  let start = rows.length;
  while (start > 0) {
    const row = rows[start - 1];
    if (row.timestamp < since || (row.event && !reportableEvent(row.event))) break;
    bytes += jsonBytes(row) + 1;
    if (bytes > budget) break;
    start--;
  }
  if (start === rows.length) return;
  if (start > 0 && rows[start - 1].ordinal >= rows[start].ordinal) return;
  const result = {
    page: { ...page, before: start ? rows[start].ordinal : page.before },
    rows: rows.slice(start),
    live,
  };
  const parsed = recentSessionDetail.safeParse(result);
  if (parsed.success && jsonBytes(result) <= budget) return result;
}

export async function readRecentSessions(
  source: Pick<CodexSource, 'recentDetailCandidates' | 'recentDetail'>,
  getReconnect: (id: string) => SessionReconnect | undefined,
  hasProcessCleanup: boolean,
  now: number,
) {
  const since = now - RECENT_SESSION_WINDOW_MS;
  const candidates = await source.recentDetailCandidates(since, RECENT_WORKSPACE_SESSIONS);
  const sessions: RecentSessionDetail[] = [];
  let remaining = RECENT_WORKSPACE_BYTES - 2;
  for (const { id } of candidates) {
    const detail = await source.recentDetail(id, RECENT_SESSION_ROWS).catch(() => undefined);
    if (!detail) continue;
    const reconnect = getReconnect(id);
    const window = recentWindow({
      ...detail, page: { ...detail.page, ...(reconnect && { reconnect }), ...(hasProcessCleanup && { hasProcessCleanup }) },
    }, since, Math.min(RECENT_SESSION_BYTES, remaining - 1));
    if (window) {
      sessions.push(window);
      remaining -= jsonBytes(window) + 1;
    }
  }
  return sessions;
}
