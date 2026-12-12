import { existsSync, statSync } from 'node:fs';
import type { MainNodeExecutionCount, MainNodeExecutionTurn } from '../src/control-types.js';
import {
  latestTimelineActivity, summarizeTimelineActivity,
  type RecentSessionDetail, type SessionContext, type SessionOutline, type SessionPage,
  type SessionTurnActivity, type SessionTurnTiming, type TimelineEvent,
} from '../src/types.js';
import { metadataFromRollout } from './context.js';
import { localImage, normalizeImagePath } from './media.js';
import { latestActivityTimestamp, latestTimelineToolCall, normalizeItem, type TimelineRecord } from './normalize.js';
import type { SourceDatabases } from './source/databases.js';
import { openCodexDatabases } from './source/databases.js';
import { savedImage } from './source/images.js';
import { completionFilePaths, messageFiles, withMessageFiles } from './source/message-files.js';
import { messageImagePath, messageImages, withMessageImages } from './source/message-images.js';
import { SessionOutlineReader } from './source/outline.js';
import { RolloutStore } from './source/rollouts.js';
import { SessionIndex } from './source/session-index.js';
import { publicSession, validId, type InternalSession } from './source/session.js';
import { activityItemSql, displayItemSql } from './source/sql.js';
import { CompletionReader, type SessionCompletion } from './source/completions.js';
import { ExecutionActivityReader, turnExecutionProgress } from './source/execution-activity.js';
import { InputRequestReader } from './source/input-requests.js';
import { ComputerUseReader } from './source/computer-use.js';
import { MainNodeExecutionReader } from './source/main-node-executions.js';
import type { SessionScope } from './session-scope.js';
import { historyTurnTiming } from './source/turn-timing.js';
import { historyUserMessageTime } from './source/user-message-time.js';

export { validId } from './source/session.js';
type TimelinePositions = Pick<RecentSessionDetail, 'rows' | 'live'> & { ambiguousCursor?: boolean };
const projectEvent = ({ toolCallAt: _toolCallAt, ...event }: TimelineRecord) => withMessageFiles(withMessageImages(event));
const rolloutHistory = (session: InternalSession) =>
  session.statusSource === 'rollout' && session.historyMode === 'legacy';
/** Coordinates metadata, persisted history and rollout readers. */
export class CodexSource {
  private databases: SourceDatabases;
  private index: SessionIndex;
  private rollouts: RolloutStore;
  private outlines: SessionOutlineReader;
  private completionReader: CompletionReader;
  private inputRequestReader: InputRequestReader;
  private computerUseReader: ComputerUseReader;
  private executionReader: MainNodeExecutionReader;
  private executionActivityReader: ExecutionActivityReader;
  constructor(
    public home: string,
    private scope?: Pick<SessionScope, 'allows' | 'include'>,
  ) {
    this.databases = openCodexDatabases(home);
    this.rollouts = new RolloutStore(home);
    this.index = new SessionIndex(home, this.databases, this.rollouts, scope?.allows);
    this.outlines = new SessionOutlineReader(this.databases, this.rollouts);
    this.completionReader = new CompletionReader(this.databases, this.rollouts);
    this.inputRequestReader = new InputRequestReader(this.databases, this.rollouts);
    this.computerUseReader = new ComputerUseReader(this.databases, this.rollouts);
    this.executionReader = new MainNodeExecutionReader(this.rollouts);
    this.executionActivityReader = new ExecutionActivityReader(this.databases, this.rollouts);
  }
  refresh(force = false) {
    return this.index.refresh(force);
  }
  include(id: string) {
    this.scope?.include(id);
  }
  allowsSession = (id: string) => this.scope?.allows(id) ?? true;
  overview() {
    return this.index.overview();
  }
  async list(query: Parameters<SessionIndex['list']>[0], pendingApprovals?: ReadonlySet<string>, userTimeSignal?: AbortSignal) {
    const page = await this.index.list(query, pendingApprovals);
    if (!userTimeSignal) return page;
    const lastUserMessages: Record<string, number> = {};
    const sessions = await this.getMany(page.sessions.map(({ id }) => id));
    for (let offset = 0; offset < sessions.length; offset += 8) {
      userTimeSignal.throwIfAborted();
      await Promise.all(sessions.slice(offset, offset + 8).map(async (session) => {
        if (session.subagent || session.parentId) return;
        const summary = await this.executionReader.summary(session, userTimeSignal, false, false).catch(() => null);
        userTimeSignal.throwIfAborted();
        const at = latestActivityTimestamp(summary?.lastUserMessageAt, historyUserMessageTime(this.databases, session));
        if (at) lastUserMessages[session.id] = at;
      }));
    }
    return { ...page, lastUserMessages };
  }
  attentionSessions(since: number) {
    return this.index.attentionSessions(since);
  }
  async recentDetailCandidates(since: number, limit: number) {
    const { running, waiting } = await this.attentionSessions(since);
    const byActivity = (a: InternalSession, b: InternalSession) => b.updatedAt - a.updatedAt;
    const active = [...running, ...waiting].sort(byActivity).slice(0, limit);
    if (active.length === limit) return active;
    // Older indexes learn the active status from the rollout itself.
    const selected = new Set(active.map(({ id }) => id));
    const legacy = (await this.index.notificationSessions()).filter((session) =>
      !session.archived && !session.subagent && rolloutHistory(session) &&
      !selected.has(session.id) && session.updatedAt >= since,
    ).sort(byActivity);
    return [...active, ...legacy.slice(0, limit - active.length)];
  }
  get(id: string) {
    return this.index.get(id);
  }
  getMany(ids: readonly string[]) {
    return this.index.getMany(ids);
  }
  private async mainNodeExecutionSession(id: string, project: string) {
    const session = await this.get(id);
    if (!session || session.cwd !== project || session.subagent) return;
    return session;
  }
  async mainNodeExecutions(id: string, project: string, offset: number, includeDispatches = false) {
    const session = await this.mainNodeExecutionSession(id, project);
    if (session) return this.executionReader.read(session, offset, includeDispatches);
  }
  mainNodeLatestActivity(session: InternalSession, signal: AbortSignal, includeMarkdown = false) {
    return this.executionActivityReader.read(session, signal, includeMarkdown);
  }
  async mainNodeLatestToolCall(session: InternalSession, signal: AbortSignal) {
    let page = await this.readTimelinePage(session, undefined, 64, true);
    if (!page.total) return (await this.rollouts.latestActivities(session, signal))?.toolCall;
    for (;;) {
      signal.throwIfAborted();
      const call = latestTimelineToolCall(page.events);
      if (call || page.next === null) return call;
      page = await this.readTimelinePage(session, page.next, 64, true);
    }
  }
  async mainNodeLatestProcess(session: InternalSession, signal: AbortSignal, turnId?: string) {
    let page = await this.readTimelinePage(session, undefined, 64, true, turnId);
    if (!page.total) {
      if (!turnId) return (await this.rollouts.latestActivities(session, signal))?.process;
      const { events } = await this.rollouts.read(session);
      signal.throwIfAborted();
      const block = latestTimelineActivity(events.filter((event) => event.turnId === turnId));
      return block && summarizeTimelineActivity(block.events);
    }
    let events = page.events;
    for (;;) {
      signal.throwIfAborted();
      const block = latestTimelineActivity(events);
      if (page.next === null || (block && block.first > 0))
        return block && summarizeTimelineActivity(block.events);
      page = await this.readTimelinePage(session, page.next, 64, true, turnId);
      events = [...page.events, ...(block?.events ?? [])].sort((a, b) => a.timestamp - b.timestamp);
    }
  }
  private async executionTurnActivity(session: InternalSession, turnId: string): Promise<SessionTurnActivity | undefined> {
    const result = await this.completionReader.exact(session, turnId);
    if (!result) return;
    const { status } = result;
    if (status !== 'running' && status !== 'completed' && status !== 'failed' && status !== 'interrupted') return;
    const finishedAt = 'finishedAt' in result ? result.finishedAt : undefined;
    const updatedAt = finishedAt ?? (session.latestTurn === turnId ? session.updatedAt : undefined);
    return { status, updatedAt };
  }
  async mainNodeExecutionTurn(session: InternalSession, turnId: string, progress: boolean, signal: AbortSignal): Promise<MainNodeExecutionTurn | undefined> {
    const activity = await this.executionTurnActivity(session, turnId);
    if (!activity || !progress) return activity;
    const latestProcess = await this.mainNodeLatestProcess(session, signal, turnId);
    let latestActivity = this.executionActivityReader.readTurn(session, turnId);
    if (!latestActivity && (session.historyMode === 'legacy' || !this.databases.history)) {
      const { events } = await this.rollouts.read(session);
      latestActivity = turnExecutionProgress(events.filter((event) => event.turnId === turnId));
    }
    return { ...activity, latestActivity, latestProcess };
  }
  async mainNodeExecutionTarget(
    id: string,
    includeLatestActivity: boolean,
    signal: AbortSignal,
    includeContext = false,
  ) {
    const session = await this.get(id);
    if (!session) return;
    const latestActivity = includeLatestActivity
      ? await this.mainNodeLatestActivity(session, signal)
      : undefined;
    const context = includeContext ? (await this.rolloutMetadata(session))?.context : undefined;
    return { session, latestActivity, context };
  }
  async mainNodeExecutionBatch(
    ids: string[],
    project: string,
    signal: AbortSignal,
    { includeTargets, includeUnresolved, includeLastUserMessages }: {
      includeTargets?: boolean;
      includeUnresolved?: boolean | 'current';
      includeLastUserMessages?: boolean;
    } = {},
  ) {
    const counts: Record<string, MainNodeExecutionCount> = {};
    const targets: Record<string, [string, string][]> = {};
    const unresolved: Record<string, [string, string][]> = {};
    const lastUserMessages: Record<string, number> = {};
    const latestTurns: Record<string, { turnId: string; startedAt: number }> = {};
    for (const session of await this.getMany(ids)) {
      signal.throwIfAborted();
      if (session.cwd !== project || session.subagent) continue;
      const summary = await this.executionReader.summary(
        session, signal, !!includeTargets, !!includeUnresolved,
      ).catch(() => null);
      signal.throwIfAborted();
      if (includeLastUserMessages) {
        const at = latestActivityTimestamp(summary?.lastUserMessageAt, historyUserMessageTime(this.databases, session));
        if (at) lastUserMessages[session.id] = at;
      }
      const rolloutTurn = summary?.latestTurn;
      const latestTurn = rolloutTurn && (!session.latestTurn || rolloutTurn.turnId === session.latestTurn) ? rolloutTurn :
        session.latestTurn && session.turnStartedAt ? { turnId: session.latestTurn, startedAt: session.turnStartedAt } : undefined;
      if (includeUnresolved === 'current' && latestTurn) latestTurns[session.id] = latestTurn;
      if (!summary) continue;
      counts[session.id] = summary.count;
      if (includeTargets && summary.targets) targets[session.id] = summary.targets;
      if (includeUnresolved && summary.unresolved) {
        unresolved[session.id] = summary.unresolved.filter(({ originTurnId, observedAt }) =>
          includeUnresolved !== 'current' || !latestTurn || originTurnId === latestTurn.turnId ||
          !observedAt || observedAt >= latestTurn.startedAt,
        ).map(({ request }) => request);
      }
    }
    return {
      counts,
      targets: includeTargets ? targets : undefined,
      unresolved: includeUnresolved ? unresolved : undefined,
      lastUserMessages: includeLastUserMessages ? lastUserMessages : undefined,
      ...(includeUnresolved === 'current' && { latestTurns }),
    };
  }
  usageSessions() {
    return this.index.usageSessions();
  }
  async completions(since: number, includeInterrupted = false) {
    return this.completionReader.read(await this.index.notificationSessions(), since, includeInterrupted);
  }
  async turnResult(id: string, turnId: string, includeReply: boolean) {
    const session = await this.get(id);
    if (!session) return;
    const event = await this.completionReader.exact(session, turnId);
    if (!event) return;
    const { summary, ...result } = 'summary' in event ? event : { ...event, summary: undefined };
    return {
      ...result,
      ...(includeReply && event.status === 'completed' && {
        reply: this.completionReader.reply({ session, turnId, summary }),
      }),
    };
  }
  completionReply(event: SessionCompletion) {
    return this.completionReader.reply(event);
  }
  async completionFiles(id: string, turnId: string, occurredAt: number) {
    const session = await this.get(id);
    if (!session) return null;
    const event = (await this.completionReader.read([session], occurredAt))
      .find((entry) => entry.status === 'completed' && entry.turnId === turnId && entry.completedAt === occurredAt);
    if (!event) return null;
    return { cwd: session.cwd, paths: completionFilePaths(this.completionReader.reply(event)) };
  }
  async inputRequests(since: number, activeOnly = false) {
    const sessions = await this.index.notificationSessions();
    return this.inputRequestReader.read(
      activeOnly ? sessions.filter(({ status }) => status === 'running' || status === 'waiting') : sessions,
      since,
    );
  }
  currentInputQuestions(session: InternalSession) {
    return this.inputRequestReader.current(session);
  }
  activity(id: string): { turnId: string; compacting: boolean; running: boolean } | undefined {
    if (!validId(id) || (this.scope && !this.scope.allows(id)) || !this.databases.history) return;
    const turn = this.latestHistoryTurn(id);
    if (!turn) return;
    const itemType = this.databases.historyColumns.has('item_type')
      ? 'item_type'
      : "json_extract(item_json,'$.type')";
    const pendingItem = this.databases.historyColumns.has('completed_at_ms')
      ? 'AND completed_at_ms IS NULL'
      : '';
    const running = ['inProgress', 'in_progress'].includes(String(turn.status));
    return {
      turnId: String(turn.turn_id),
      running,
      compacting:
        running &&
        !!this.databases.history
          .prepare(
            `SELECT 1 FROM thread_items WHERE thread_id=? AND turn_id=?
             AND lower(replace(${itemType},'_',''))='contextcompaction' ${pendingItem} LIMIT 1`,
          )
          .get(id, turn.turn_id!),
    };
  }
  private latestHistoryTurn(id: string) {
    return this.databases.history?.prepare(
      'SELECT turn_id,status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1',
    ).get(id);
  }
  async version(id: string) {
    const s = await this.get(id);
    if (!s) return '';
    const file = this.rollouts.safeFile(s.file);
    let fingerprint = 'missing';
    if (file) {
      const stat = statSync(file);
      fingerprint = `${stat.size}-${stat.mtimeMs}`;
    }
    return JSON.stringify([s.updatedAt, s.status, s.title, s.cwd, fingerprint, s.reasoningEffort]);
  }
  private async rolloutMetadata(session: InternalSession) {
    const file = this.rollouts.safeFile(session.file);
    return file ? metadataFromRollout(file).catch(() => undefined) : undefined;
  }
  private sessionContext(s: InternalSession, context?: SessionContext): SessionContext | undefined {
    const { history, historyColumns } = this.databases;
    if (!history || s.historyMode === 'legacy') return context;
    try {
      const itemType = historyColumns.has('item_type')
        ? 'item_type'
        : "json_extract(item_json,'$.type')";
      const counts = history
        .prepare(
          `SELECT count(*) AS total, count(*) FILTER (
             WHERE completed_at_ms IS NOT NULL AND lower(replace(${itemType},'_','')) IN ('contextcompaction','compaction')
           ) AS compactions FROM thread_items WHERE thread_id=?`,
        )
        .get(s.id)!;
      if (!counts.total) return context;
      return {
        usedTokens: null,
        limitTokens: null,
        percent: null,
        updatedAt: null,
        ...context,
        compactionCount: Math.max(context?.compactionCount ?? 0, Number(counts.compactions)),
      };
    } catch {
      return context;
    }
  }
  private async readTimelinePage(
    s: InternalSession, before: number | undefined, limit: number, compact = false, turnId?: string,
    positions?: TimelinePositions,
  ) {
    const { id } = s;
    const project = compact ? activityItemSql : displayItemSql;
    const warnings: string[] = [];
    let events: TimelineRecord[] = [];
    let total = 0;
    let next: number | null = null;
    let hasComputerUse = false;
    let turnTiming: SessionTurnTiming | undefined;
    let orderByTimestamp = false;
    if (this.databases.history && s.historyMode !== 'legacy') {
      try {
        const { historyColumns, realtimeColumns } = this.databases;
        const historyUpdated = historyColumns.has('updated_at_ms') ? 'i.updated_at_ms' : 'NULL';
        if (!compact) total = Number(
          this.databases.history
            .prepare('SELECT count(*) AS n FROM thread_items WHERE thread_id=?')
            .get(id)!.n,
        );
        const rows = this.databases.history
          .prepare(
            `SELECT i.item_id,${project('i.item_json')} AS item_json,i.rollout_ordinal,i.created_at_ms,i.turn_id,i.started_at_ms,i.completed_at_ms,
               ${historyUpdated} AS updated_at_ms
             FROM (SELECT turn_id,item_id FROM thread_items WHERE thread_id=?
               ${turnId ? 'AND turn_id=?' : ''} AND rollout_ordinal<? ORDER BY rollout_ordinal DESC LIMIT ?) AS page
             JOIN thread_items i ON i.thread_id=? AND i.turn_id=page.turn_id AND i.item_id=page.item_id
             ORDER BY i.rollout_ordinal DESC`,
          )
          .all(id, ...(turnId ? [turnId] : []), before ?? Number.MAX_SAFE_INTEGER, limit + 1, id);
        if (compact) total = rows.length;
        const hasMore = rows.length > limit;
        if (positions && hasMore && rows[limit - 1].rollout_ordinal === rows[limit].rollout_ordinal)
          positions.ambiguousCursor = true;
        if (hasMore) rows.pop();
        rows.reverse();
        for (const row of rows) {
          const position: TimelinePositions['rows'][number] | undefined = positions && {
            ordinal: Number(row.rollout_ordinal), timestamp: Number(row.created_at_ms),
          };
          if (position) positions?.rows.push(position);
          try {
            const e = normalizeItem(
              JSON.parse(String(row.item_json)),
              String(row.item_id),
              Number(row.created_at_ms),
              String(row.turn_id),
            );
            if (e) {
              if (compact && e.kind === 'tool')
                e.toolCallAt = latestActivityTimestamp(row.started_at_ms) ?? latestActivityTimestamp(e.timestamp);
              if (e.kind === 'tool' || e.kind === 'reasoning')
                e.lastActivityAt = latestActivityTimestamp(row.completed_at_ms, row.updated_at_ms);
              e.durationMs ??=
                row.completed_at_ms && row.started_at_ms
                  ? Number(row.completed_at_ms) - Number(row.started_at_ms)
                  : undefined;
              events.push(e);
              if (position) position.event = e;
            }
          } catch {
            warnings.push('一条执行记录无法解析，已跳过。');
          }
        }
        if (hasMore && rows[0]) next = Number(rows[0].rollout_ordinal);
        if (!compact) turnTiming = historyTurnTiming(this.databases, s);
        if (before === undefined && (!turnId || realtimeColumns.has('turn_id'))) {
          try {
            const started = realtimeColumns.has('started_at_ms') ? 'started_at_ms' : 'NULL';
            const updated = realtimeColumns.has('updated_at_ms') ? 'updated_at_ms' : 'NULL';
            const completed = realtimeColumns.has('completed_at_ms') ? 'completed_at_ms' : 'NULL';
            const turn = realtimeColumns.has('turn_id') ? 'turn_id' : 'NULL';
            const live = this.databases.history
              .prepare(
                `SELECT item_id,${project('item_json')} AS item_json,created_at_ms,
                   ${started} AS started_at_ms, ${updated} AS updated_at_ms, ${completed} AS completed_at_ms, ${turn} AS turn_id
                 FROM thread_realtime_items WHERE thread_id=? ${turnId ? 'AND turn_id=?' : ''}
                 ORDER BY rollout_ordinal`,
              )
              .all(id, ...(turnId ? [turnId] : []));
            orderByTimestamp = live.length > 0;
            for (const row of live) {
              try {
                const e = normalizeItem(
                  JSON.parse(String(row.item_json)),
                  String(row.item_id),
                  Number(row.created_at_ms),
                  typeof row.turn_id === 'string' ? row.turn_id : undefined,
                );
                if (e) {
                  const i = events.findIndex((x) => x.id === e.id);
                  if (e.kind === 'tool' || e.kind === 'reasoning') {
                    const previous = events[i];
                    if (compact && e.kind === 'tool') {
                      e.toolCallAt = latestActivityTimestamp(row.started_at_ms) ?? previous?.toolCallAt ?? latestActivityTimestamp(e.timestamp);
                    }
                    e.lastActivityAt = latestActivityTimestamp(
                      e.timestamp, row.updated_at_ms, row.completed_at_ms,
                      previous?.timestamp, previous?.lastActivityAt,
                    );
                    e.timestamp = previous?.timestamp ?? e.timestamp;
                    e.turnId = previous?.turnId ?? e.turnId;
                  }
                  if (i >= 0) events[i] = e;
                  else events.push(e);
                  positions?.live.push(e);
                }
              } catch {}
            }
            if (compact && events.length && !total) total = events.length;
          } catch {}
        }
      } catch {
        warnings.push('执行历史暂时不可读，已尝试 JSONL 记录。');
        total = 0;
      }
    }
    const usedRollout = !total && !compact;
    if (usedRollout) {
      const parsed = await this.rollouts.read(s);
      turnTiming = parsed.turnTiming;
      hasComputerUse = parsed.events.some((event) => event.computerUse);
      events = parsed.events;
      total = events.length;
      const end = before ?? total;
      const start = Math.max(0, end - limit);
      events = events.slice(start, end);
      next = start > 0 ? start : null;
      if (positions) {
        positions.rows = events.map((event, index) => ({ ordinal: start + index, timestamp: event.timestamp, event }));
        positions.live = [];
      }
      if (s.statusSource === 'rollout') s.status = parsed.status;
      if (!this.rollouts.safeFile(s.file))
        warnings.push('此会话的本地记录文件不存在或不在允许的会话目录内。');
    }
    if (before === undefined && s.status === 'running' && this.databases.history && total > 0 &&
        (!turnId || s.latestTurn === turnId)) {
      const pending = await this.rollouts.pendingTools(s, turnId);
      for (const event of pending) {
        if (events.some((e) => e.id === event.id)) continue;
        events.push(event);
        positions?.live.push(event);
      }
      orderByTimestamp = true;
    }
    if (orderByTimestamp) events.sort((a, b) => a.timestamp - b.timestamp);
    return { events, total, next, turnTiming, hasComputerUse, warnings, usedRollout };
  }
  async detail(id: string, before?: number, limit = 70, turnId?: string): Promise<SessionPage | null> {
    const s = await this.get(id);
    if (!s) return null;
    const timeline = await this.readTimelinePage(s, before, limit);
    return { ...await this.detailMetadata(s, timeline, turnId), events: timeline.events.map(projectEvent) };
  }
  async recentDetail(id: string, limit: number): Promise<RecentSessionDetail | undefined> {
    const indexed = await this.get(id);
    if (!indexed || indexed.archived || !this.allowsSession(id)) return;
    // Background probes can project a legacy rollout status without changing the session index.
    const s = { ...indexed };
    if (s.status !== 'running' && s.status !== 'waiting' && !rolloutHistory(s)) return;
    const positions: TimelinePositions = { rows: [], live: [] };
    const timeline = await this.readTimelinePage(s, undefined, limit, false, undefined, positions);
    // A temporary SQLite fallback can change cursor domains as soon as SQLite is readable again.
    if (positions.ambiguousCursor || (timeline.usedRollout && s.historyMode !== 'legacy')) return;
    const page = await this.detailMetadata(s, timeline);
    if (s.statusSource === 'history') {
      const turn = this.latestHistoryTurn(id);
      if (!turn || turn.turn_id !== s.latestTurn || !['inProgress', 'in_progress'].includes(String(turn.status))) return;
    }
    if (page.session.status !== 'running' && page.session.status !== 'waiting') return;
    return {
      page,
      rows: positions.rows.map(({ event, ...row }) => event ? { ...row, event: projectEvent(event) } : row),
      live: positions.live.map(projectEvent),
    };
  }
  private async detailMetadata(
    s: InternalSession, { events, total, next, turnTiming, hasComputerUse, warnings }: Awaited<ReturnType<CodexSource['readTimelinePage']>>,
    turnId?: string,
  ): Promise<Omit<SessionPage, 'events'>> {
    const version = await this.version(s.id);
    const metadata = await this.rolloutMetadata(s);
    const activity = turnId ? await this.executionTurnActivity(s, turnId).catch(() => undefined) : undefined;
    return {
      session: publicSession(s),
      reasoningEffort: s.reasoningEffort ?? metadata?.reasoningEffort,
      total,
      before: next,
      version,
      turnTiming: !turnId || s.latestTurn === turnId ? turnTiming : undefined,
      ...(activity && turnId && { selectedTurn: { turnId, ...activity } }),
      hasComputerUse:
        hasComputerUse ||
        events.some((event) => event.computerUse) ||
        this.computerUseReader.has(s, version),
      warnings: [...new Set(warnings)],
      context: this.sessionContext(s, metadata?.context),
    };
  }
  async outline(id: string): Promise<SessionOutline | null> {
    const session = await this.get(id);
    return session ? this.outlines.read(session, await this.version(id)) : null;
  }
  async computerUse(id: string, before?: number, limit?: number) {
    const session = await this.get(id);
    return session
      ? this.computerUseReader.page(session, await this.version(id), before, limit)
      : null;
  }
  async computerUseImage(id: string, itemId: string, index: number) {
    const session = await this.get(id);
    return session
      ? this.computerUseReader.image(session, await this.version(id), itemId, index)
      : null;
  }
  private async message(session: InternalSession, itemId: string, preferRealtime = false) {
    const id = session.id;
    const { history } = this.databases;
    if (history) {
      const saved = () =>
        history
          .prepare(`SELECT ${displayItemSql('item_json')} AS item_json FROM thread_items WHERE thread_id=? AND item_id=? LIMIT 1`)
          .get(id, itemId);
      const live = () => {
        try {
          return history
            .prepare(`SELECT ${displayItemSql('item_json')} AS item_json FROM thread_realtime_items WHERE thread_id=? AND item_id=? LIMIT 1`)
            .get(id, itemId);
        } catch {
          // Older history databases have no realtime table.
        }
      };
      const row = preferRealtime ? live() ?? saved() : saved() ?? live();
      if (row) {
        try {
          const event = normalizeItem(JSON.parse(String(row.item_json)), itemId, 0);
          if (event) return event;
        } catch {
          return null;
        }
      } else if (session.historyMode !== 'legacy') return null;
    }
    const parsed = await this.rollouts.read(session);
    return parsed.events.find((event) => event.id === itemId) ?? null;
  }
  async fileLink(id: string, itemId: string, linkId: string) {
    const session = await this.get(id);
    if (!session) return null;
    const event = await this.message(session, itemId, true);
    const link = event && messageFiles(event).find((file) => file.id === linkId);
    return link ? { cwd: session.cwd, link } : null;
  }
  async image(id: string, itemId: string, imageIndex?: number) {
    const session = await this.get(id);
    if (!session) return null;
    const event = await this.message(session, itemId);
    if (!event) return null;
    if (imageIndex !== undefined) {
      const image = messageImages(event)[imageIndex];
      return image?.source ? localImage(messageImagePath(image.source)) : null;
    }
    if (!event.image || !event.text) return null;
    const file = normalizeImagePath(event.text);
    if (existsSync(file)) return localImage(file);
    const saved = await savedImage(this.rollouts.safeFile(session.file), itemId);
    if (saved) return saved;
    return localImage(file);
  }
  async export(id: string) {
    const session = await this.get(id);
    if (!session) return null;
    let before: number | undefined;
    let batches: TimelineEvent[][] = [];
    for (;;) {
      const page = await this.detail(id, before, 200);
      if (!page) break;
      batches.unshift(page.events);
      if (page.before === null) break;
      before = page.before;
    }
    return (
      `# ${session.title}\n\n项目：${session.cwd}\n\n会话：${id}\n\n` +
      batches
        .flat()
        .map(
          (e) =>
            `## ${e.kind === 'user' ? '你' : e.kind === 'assistant' ? 'Codex' : (e.title ?? e.name ?? e.kind)} · ${new Date(e.timestamp).toISOString()}\n\n${e.text}\n${e.output ? '\n```text\n' + e.output + '\n```\n' : ''}`,
        )
        .join('\n')
    );
  }
  close() {
    this.databases.state?.close();
    this.databases.history?.close();
  }
}
