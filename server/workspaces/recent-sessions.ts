import type { RecentSessionDetail, SessionPage } from '../../src/types.js';
import { jsonBytes } from '../transport/recent-sessions.js';

const maxSessions = 256;
const maxBytes = 4 * 1024 * 1024;

type WorkspaceSnapshot = {
  expiresAt: number;
  bytes: number;
  sessions: Map<string, RecentSessionDetail>;
};

/** The gateway owns these snapshots for the lifetime of the current authenticated peer. */
export class RecentSessionCache {
  private workspaces = new Map<string, WorkspaceSnapshot>();
  private count = 0;
  private bytes = 0;

  replace(workspaceId: string, sessions: RecentSessionDetail[], expiresAt: number) {
    this.forget(workspaceId);
    if (!sessions.length) return;
    const bytes = jsonBytes(sessions);
    while (this.count + sessions.length > maxSessions || this.bytes + bytes > maxBytes) {
      const oldest = this.workspaces.keys().next().value;
      if (oldest === undefined) return;
      this.forget(oldest);
    }
    this.workspaces.set(workspaceId, {
      expiresAt, bytes, sessions: new Map(sessions.map((session) => [session.page.session.id, session])),
    });
    this.count += sessions.length;
    this.bytes += bytes;
  }

  read(workspaceId: string, threadId: string, before: number | undefined, limit: number): SessionPage | undefined {
    const snapshot = this.workspaces.get(workspaceId);
    if (!snapshot) return;
    if (snapshot.expiresAt <= performance.now()) {
      this.forget(workspaceId);
      return;
    }
    const detail = snapshot.sessions.get(threadId);
    if (!detail) return;
    const { page, rows, live } = detail;
    const end = before === undefined ? rows.length : rows.findIndex((row) => row.ordinal === before);
    if (end <= 0) return;
    // Older requests that cross the window can be answered by a single Client read.
    if (before !== undefined && end < limit && page.before !== null) return;
    const start = Math.max(0, end - limit);
    const events = rows.slice(start, end).flatMap(({ event }) => event ? [event] : []);
    if (before === undefined && live.length) {
      for (const event of live) {
        const index = events.findIndex((saved) => saved.id === event.id);
        if (index >= 0) events[index] = event;
        else events.push(event);
      }
      events.sort((a, b) => a.timestamp - b.timestamp);
    }
    return { ...page, events, before: start > 0 || page.before !== null ? rows[start].ordinal : null };
  }

  forgetSession(workspaceId: string, threadId: string) {
    const snapshot = this.workspaces.get(workspaceId);
    const detail = snapshot?.sessions.get(threadId);
    if (!snapshot || !detail) return;
    const remaining = [...snapshot.sessions.values()].filter((entry) => entry !== detail);
    this.replace(workspaceId, remaining, snapshot.expiresAt);
    return detail.page.version;
  }

  forget(workspaceId: string) {
    const snapshot = this.workspaces.get(workspaceId);
    if (!snapshot) return;
    this.count -= snapshot.sessions.size;
    this.bytes -= snapshot.bytes;
    this.workspaces.delete(workspaceId);
  }

  expire(now: number) {
    for (const [workspaceId, snapshot] of this.workspaces) {
      if (snapshot.expiresAt <= now) this.forget(workspaceId);
    }
  }

  clear() {
    this.workspaces.clear();
    this.count = this.bytes = 0;
  }
}
