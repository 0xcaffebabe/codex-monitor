import type { MainNodeLatestActivity, MainNodeOrdinarySession } from '../../src/control-types.js';
import { jsonBytes, RECENT_SESSION_WINDOW_MS } from '../transport/recent-sessions.js';

type Entry = {
  scope: string;
  workspaceId: string;
  id: string;
  activity: MainNodeLatestActivity;
  standalone?: MainNodeOrdinarySession;
  expires: number;
  requested: number;
  bytes: number;
};

const placeholders = new Set(['会话仍在执行', '等待会话确认', '最近一轮已完成', '最近一轮已中断',
  '最近一轮执行失败', '等待下一轮', '等待同步会话状态', '等待刷新执行记录', '目标节点离线']);

export class OverviewProgressCache {
  private entries = new Map<string, Entry>();
  private bytes = 0;
  private sequence = 0;

  begin(scope: string, workspaceId: string) {
    const requested = ++this.sequence;
    const keyFor = (id: string) => JSON.stringify([scope, workspaceId, id]);
    const read = (id: string) => {
      const key = keyFor(id);
      const entry = this.entries.get(key);
      if (entry && entry.expires <= performance.now()) {
        this.remove(key);
        return;
      }
      return entry;
    };
    return {
      read: (id: string) => read(id)?.activity,
      standalone: () => [...this.entries.values()].flatMap((entry) =>
        entry.scope === scope && entry.workspaceId === workspaceId && entry.standalone && entry.expires > performance.now()
          ? [{ ...entry.standalone, status: 'stale' as const }] : []),
      forget: (id: string) => {
        const entry = read(id);
        if (entry && entry.requested <= requested) this.remove(keyFor(id));
      },
      update: (id: string, activity?: MainNodeLatestActivity, standalone?: MainNodeOrdinarySession) => {
        const previous = read(id);
        if (!activity?.text.trim() || placeholders.has(activity.text.trim()) || !(activity.occurredAt > 0) ||
            (previous && (requested < previous.requested || previous.activity.occurredAt > activity.occurredAt)))
          return previous?.activity;
        const key = keyFor(id);
        const bytes = jsonBytes([key, activity, standalone]);
        if (bytes > 4 * 1024 * 1024) return activity;
        this.remove(key);
        while (this.entries.size >= 256 || this.bytes + bytes > 4 * 1024 * 1024)
          this.remove(this.entries.keys().next().value!);
        this.entries.set(key, { scope, workspaceId, id, activity, standalone, requested, bytes,
          expires: performance.now() + RECENT_SESSION_WINDOW_MS });
        this.bytes += bytes;
        return activity;
      },
    };
  }

  private remove(key: string) {
    this.bytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }

  forgetWorkspace(workspaceId: string) {
    for (const [key, entry] of this.entries) if (entry.workspaceId === workspaceId) this.remove(key);
  }

  expire(now: number) {
    for (const [key, entry] of this.entries) if (entry.expires <= now) this.remove(key);
  }
}
