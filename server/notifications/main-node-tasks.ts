import type { DatabaseSync } from 'node:sqlite';
import { dispatchOwner } from '../turn-waits/dispatch-ownership.js';
import type { MainNodeCompletion, MainNodeManagingSession } from '../../src/types.js';
import type { ManagedTurnWaits } from '../turn-waits/managed.js';
import {
  isTerminalTurnWait,
  type TurnWaitResult,
  type TurnWaitTarget,
  type WorkspaceTurn,
} from '../turn-waits/protocol.js';
import type { TurnWaits } from '../turn-waits/service.js';
import type { BrowserTurnEnd, TurnEndEvent } from './events.js';

type Workspace = { id: string; name: string };
type DispatchTarget = TurnWaitTarget & { rejectedAt?: number | null };
type AppendIdentity = { sessionId: string; messageDigest: string };
type Dispatch = DispatchTarget & {
  seq: number;
  appendSessionId: string | null;
  retryOf: string | null;
};
type TaskResult = MainNodeCompletion & { failed: boolean; finishedAt: number };
type Report = {
  turnId: string;
  workspaceName: string;
  event: string;
  larkEvent: string | null;
  larkGeneration: number | null;
};
type Release = (input: {
  workspace: Workspace;
  event: TurnEndEvent;
  result: TaskResult;
  browser: boolean;
  lark?: { event: TurnEndEvent; generation: number };
}) => 'await_watch' | void;

const address = ({ workspaceId, sessionId, turnId }: WorkspaceTurn) =>
  [workspaceId, sessionId, turnId] as const;
const requestKey = ({ workspaceId, requestId }: TurnWaitTarget) => `${workspaceId}:${requestId}`;

/** The Server owns verified dispatches and terminal reports awaiting publication. */
export class MainNodeTasks {
  private readonly deliveredDispatchOrigins;

  constructor(
    private readonly db: DatabaseSync,
    private readonly waits: Pick<TurnWaits, 'snapshot' | 'outcome' | 'requestsForTurn'>,
    private readonly managed: Pick<ManagedTurnWaits, 'notificationBatches' | 'notificationOrigin'>,
    private readonly resolveManager?: (workspaceId: string, originId: string) => MainNodeManagingSession | undefined,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS main_node_task_dispatches (
      target_workspace_id TEXT NOT NULL, request_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES monitor_workspaces(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, turn_id TEXT NOT NULL, rejected_at INTEGER,
      PRIMARY KEY (target_workspace_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS main_node_task_dispatch_origins ON
      main_node_task_dispatches(workspace_id, session_id, turn_id);
    CREATE TABLE IF NOT EXISTS main_node_task_dispatch_times (
      target_workspace_id TEXT NOT NULL, request_id TEXT NOT NULL, dispatched_at INTEGER NOT NULL,
      PRIMARY KEY (target_workspace_id, request_id),
      FOREIGN KEY (target_workspace_id, request_id)
        REFERENCES main_node_task_dispatches(target_workspace_id, request_id) ON DELETE CASCADE
    );
    CREATE TRIGGER IF NOT EXISTS main_node_task_dispatch_time AFTER INSERT ON main_node_task_dispatches
    BEGIN
      INSERT INTO main_node_task_dispatch_times VALUES (
        new.target_workspace_id, new.request_id, CAST(unixepoch('subsec') * 1000 AS INTEGER)
      );
    END;
    CREATE TABLE IF NOT EXISTS main_node_task_appends (
      seq INTEGER PRIMARY KEY, target_workspace_id TEXT NOT NULL, request_id TEXT NOT NULL,
      session_id TEXT NOT NULL, message_digest TEXT NOT NULL, retry_of TEXT,
      UNIQUE (target_workspace_id, request_id),
      FOREIGN KEY (target_workspace_id, request_id)
        REFERENCES main_node_task_dispatches(target_workspace_id, request_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS main_node_task_append_messages
      ON main_node_task_appends(message_digest, seq DESC);
    CREATE TABLE IF NOT EXISTS main_node_task_reports (
      workspace_id TEXT NOT NULL REFERENCES monitor_workspaces(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, root_turn_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      workspace_name TEXT NOT NULL, event TEXT NOT NULL, lark_event TEXT, lark_generation INTEGER,
      PRIMARY KEY (workspace_id, session_id, root_turn_id, turn_id)
    );
    CREATE TABLE IF NOT EXISTS main_node_task_results (
      workspace_id TEXT NOT NULL REFERENCES monitor_workspaces(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, turn_id TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY (workspace_id, session_id, turn_id)
    );`);
    this.deliveredDispatchOrigins = db.prepare(`SELECT DISTINCT d.workspace_id AS workspaceId, d.session_id AS sessionId
      FROM turn_wait_requests r
      JOIN main_node_task_dispatches d ON d.target_workspace_id=r.workspace_id AND d.request_id=r.request_id
      WHERE r.workspace_id=? AND r.session_id=? AND r.delivery_state='succeeded'
        AND (d.workspace_id<>r.workspace_id OR d.session_id<>r.session_id)`);
  }

  managementAddress(workspaceId: string, sessionId: string, turnId?: string) {
    if (!this.resolveManager) return;
    const origin = turnId ? this.root({ workspaceId, sessionId, turnId }) : { workspaceId, sessionId };
    return this.resolveManager(origin.workspaceId, origin.sessionId);
  }

  hasPendingReports() {
    return !!this.db.prepare('SELECT 1 FROM main_node_task_reports LIMIT 1').get();
  }

  overviewDispatches(workspaceId: string, sessionIds: string[]) {
    const rows = this.db.prepare(`
      SELECT d.session_id AS parentId, d.turn_id AS originTurnId, d.target_workspace_id AS workspaceId,
        d.request_id AS requestId, d.rejected_at AS rejectedAt, t.dispatched_at AS dispatchedAt,
        a.retry_of AS retryOf
      FROM main_node_task_dispatches d
      LEFT JOIN main_node_task_dispatch_times t USING (target_workspace_id, request_id)
      LEFT JOIN main_node_task_appends a USING (target_workspace_id, request_id)
      WHERE d.workspace_id=? AND d.session_id IN (SELECT value FROM json_each(?))
      ORDER BY d.rowid
    `).all(workspaceId, JSON.stringify(sessionIds)) as (DispatchTarget & {
      parentId: string;
      originTurnId: string;
      dispatchedAt: number | null;
      retryOf: string | null;
    })[];
    const owners = new Map<string, WorkspaceTurn | undefined>();
    const legacyFinishes = new Map<string, number | undefined>();
    return rows.map(({ parentId, originTurnId, dispatchedAt, retryOf, ...target }) => {
      const result = this.dispatchResult(target);
      const { sessionId, turnId } = result;
      let owner: WorkspaceTurn | undefined;
      if (sessionId && turnId) {
        const key = address({ workspaceId: result.workspaceId, sessionId, turnId }).join(':');
        if (!owners.has(key)) owners.set(key, dispatchOwner(this.db, { workspaceId: result.workspaceId, sessionId, turnId }));
        owner = owners.get(key);
      }
      const managing = !owner || (owner.workspaceId === workspaceId && owner.sessionId === parentId);
      const originKey = `${parentId}:${originTurnId}`;
      if (dispatchedAt === null && !legacyFinishes.has(originKey)) {
        legacyFinishes.set(originKey, this.waits.outcome({ workspaceId, sessionId: parentId, turnId: originTurnId })?.finishedAt);
      }
      // Older rows can use an upper bound from their own origin turn or definitive rejection.
      const dispatchTimeUpperBound = dispatchedAt ?? legacyFinishes.get(originKey) ?? target.rejectedAt ?? undefined;
      return { parentId, originTurnId, result, owner, managing, dispatchTimeUpperBound, retryOf: retryOf ?? undefined };
    });
  }

  begin(origin: WorkspaceTurn, target: TurnWaitTarget, append?: AppendIdentity) {
    const insert = this.db.prepare(`INSERT INTO main_node_task_dispatches VALUES (?,?,?,?,?,NULL)
      ON CONFLICT(target_workspace_id,request_id) DO UPDATE SET rejected_at=NULL
      WHERE workspace_id=excluded.workspace_id AND session_id=excluded.session_id
        AND turn_id=excluded.turn_id AND rejected_at IS NOT NULL`);
    const register = () =>
      !!insert.run(target.workspaceId, target.requestId, ...address(origin)).changes;
    if (!append) return register();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const registered = register();
      if (registered) this.recordAppend(origin, target, append);
      this.db.exec('COMMIT');
      return registered;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private recordAppend(origin: WorkspaceTurn, target: TurnWaitTarget, append: AppendIdentity) {
    // Record a retry only after the earlier append is confirmed unsent.
    const previous = this.db
      .prepare(
        `SELECT a.target_workspace_id AS workspaceId, a.request_id AS requestId,
      d.rejected_at AS rejectedAt FROM main_node_task_appends a
      JOIN main_node_task_dispatches d USING (target_workspace_id, request_id)
      WHERE a.message_digest=? AND a.target_workspace_id=? AND a.session_id=? AND a.request_id<>?
        AND d.workspace_id=? AND d.session_id=? AND d.turn_id=?
      ORDER BY a.seq DESC LIMIT 1`,
      )
      .get(
        append.messageDigest,
        target.workspaceId,
        append.sessionId,
        target.requestId,
        ...address(origin),
      ) as DispatchTarget | undefined;
    const retryOf =
      previous && this.dispatchResult(previous).status === 'delivery_failed'
        ? previous.requestId
        : null;
    this.db
      .prepare(
        `INSERT INTO main_node_task_appends
      (target_workspace_id,request_id,session_id,message_digest,retry_of) VALUES (?,?,?,?,?)
      ON CONFLICT(target_workspace_id,request_id) DO NOTHING`,
      )
      .run(target.workspaceId, target.requestId, append.sessionId, append.messageDigest, retryOf);
  }

  reject(origin: WorkspaceTurn, target: TurnWaitTarget) {
    this.db
      .prepare(
        `UPDATE main_node_task_dispatches SET rejected_at=?
      WHERE target_workspace_id=? AND request_id=? AND workspace_id=? AND session_id=? AND turn_id=?`,
      )
      .run(Date.now(), target.workspaceId, target.requestId, ...address(origin));
  }

  isChildSession(workspaceId: string, sessionId: string) {
    const origins = this.deliveredDispatchOrigins.all(workspaceId, sessionId) as Omit<WorkspaceTurn, 'turnId'>[];
    if (origins.some((origin) => origin.workspaceId !== workspaceId)) return true;
    if (!origins.length || this.resolveManager?.(workspaceId, sessionId)) return false;
    // A historical dispatch to the session that took over its origin is now within the parent.
    return origins.some((origin) => this.resolveManager?.(workspaceId, origin.sessionId)?.sessionId !== sessionId);
  }

  /** Called in the same transaction that persists the outcome and any delivery receipts. */
  defer(workspace: Workspace, report: BrowserTurnEnd, larkGeneration?: number) {
    const turn = { workspaceId: workspace.id, sessionId: report.sessionId, turnId: report.turnId };
    const root = this.root(turn);
    const resume = root.turnId !== turn.turnId || root.sessionId !== turn.sessionId;
    if (
      !resume &&
      !this.dispatches(root).length &&
      !this.managed.notificationBatches(root).length &&
      !this.resolveManager?.(root.workspaceId, root.sessionId)
    )
      return;
    if (!this.waits.outcome(turn)) return;
    const deferred = resume ? 'resume' : 'origin';
    const generation = resume ? larkGeneration : undefined;
    const resolved = this.result(root);
    if (resolved && (resolved.turnId !== turn.turnId || generation === undefined)) return deferred;
    const { sessionId, turnId, title, project, occurredAt } = report;
    const event: TurnEndEvent =
      report.kind === 'session.completed'
        ? { sessionId, turnId, title, project, occurredAt, kind: report.kind, summary: '' }
        : { sessionId, turnId, title, project, occurredAt, kind: 'session.failed' };
    this.db
      .prepare(
        `INSERT INTO main_node_task_reports VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace_id,session_id,root_turn_id,turn_id) DO UPDATE SET
        lark_event=coalesce(excluded.lark_event, lark_event),
        lark_generation=coalesce(excluded.lark_generation, lark_generation)`,
      )
      .run(
        ...address(root),
        turnId,
        workspace.name,
        JSON.stringify(event),
        generation === undefined
          ? null
          : JSON.stringify(report.kind === 'session.interrupted' ? event : report),
        generation ?? null,
      );
    return deferred;
  }

  /** Move pre-upgrade origin payloads to the delivery queue in the caller's transaction. */
  recoverOriginLark(release: (workspace: Workspace, event: TurnEndEvent, generation: number) => void) {
    const reports = this.db.prepare(`SELECT rowid, workspace_id AS workspaceId, workspace_name AS workspaceName,
      lark_event AS larkEvent, lark_generation AS generation FROM main_node_task_reports
      WHERE turn_id=root_turn_id AND lark_generation IS NOT NULL
        AND json_extract(lark_event,'$.sessionId')=session_id`).all() as {
      rowid: number; workspaceId: string; workspaceName: string; larkEvent: string; generation: number;
    }[];
    const clear = this.db.prepare('UPDATE main_node_task_reports SET lark_event=NULL,lark_generation=NULL WHERE rowid=?');
    for (const { rowid, workspaceId, workspaceName, larkEvent, generation } of reports) {
      release({ id: workspaceId, name: workspaceName }, JSON.parse(larkEvent) as TurnEndEvent, generation);
      clear.run(rowid);
    }
  }

  /** The caller records both channel releases and commits before exposing the browser snapshot. */
  drain(release: Release) {
    const roots = this.db
      .prepare(
        `SELECT DISTINCT workspace_id AS workspaceId,
      session_id AS sessionId, root_turn_id AS turnId FROM main_node_task_reports`,
      )
      .all() as WorkspaceTurn[];
    const select = this.db.prepare(`SELECT turn_id AS turnId, workspace_name AS workspaceName,
      event, lark_event AS larkEvent, lark_generation AS larkGeneration FROM main_node_task_reports
      WHERE workspace_id=? AND session_id=? AND root_turn_id=? AND turn_id=?`);
    const finish = this.db.prepare('INSERT INTO main_node_task_results VALUES (?,?,?,?)');
    const clear = this.db.prepare(`DELETE FROM main_node_task_reports
      WHERE workspace_id=? AND session_id=? AND root_turn_id=?`);
    const clearIntermediate = this.db.prepare(`DELETE FROM main_node_task_reports
      WHERE workspace_id=? AND session_id=? AND root_turn_id=? AND turn_id<>?`);
    for (const root of roots) {
      const previous = this.result(root);
      const result = previous ?? this.evaluate(root);
      if (!result) continue;
      const report = select.get(...address(root), result.turnId) as Report | undefined;
      if (!report) continue;
      if (!previous) finish.run(...address(root), JSON.stringify(result));
      const finalResume = result.turnId !== root.turnId || result.origin !== undefined;
      const decision = release({
        workspace: { id: root.workspaceId, name: report.workspaceName },
        event: JSON.parse(report.event) as TurnEndEvent,
        result,
        browser: !previous,
        ...(finalResume && report.larkEvent &&
          report.larkGeneration !== null && {
            lark: {
              event: JSON.parse(report.larkEvent) as TurnEndEvent,
              generation: report.larkGeneration,
            },
          }),
      });
      if (decision === 'await_watch') clearIntermediate.run(...address(root), result.turnId);
      else clear.run(...address(root));
    }
  }

  private dispatches(turn: WorkspaceTurn) {
    return this.db
      .prepare(
        `SELECT d.rowid AS seq, d.target_workspace_id AS workspaceId,
      d.request_id AS requestId, d.rejected_at AS rejectedAt,
      a.session_id AS appendSessionId, a.retry_of AS retryOf FROM main_node_task_dispatches d
      LEFT JOIN main_node_task_appends a USING (target_workspace_id, request_id)
      WHERE d.workspace_id=? AND d.session_id=? AND d.turn_id=? ORDER BY d.rowid`,
      )
      .all(...address(turn)) as Dispatch[];
  }

  private dispatchResult(target: DispatchTarget): TurnWaitResult {
    const result = this.waits.snapshot(target);
    if (!result.deliveryState && target.rejectedAt) return { ...result, status: 'delivery_failed' };
    return result;
  }

  private root(turn: WorkspaceTurn) {
    let current = turn;
    const visited = new Set<string>();
    while (!visited.has(address(current).join(':'))) {
      visited.add(address(current).join(':'));
      const origin = this.waits
        .requestsForTurn(current)
        .map(({ requestId }) => this.managed.notificationOrigin(current, requestId))
        .find((origin) => origin !== undefined);
      if (!origin) return current;
      current = origin;
    }
    return turn;
  }

  private result(root: WorkspaceTurn) {
    const row = this.db
      .prepare(
        'SELECT result FROM main_node_task_results WHERE workspace_id=? AND session_id=? AND turn_id=?',
      )
      .get(...address(root));
    return row && (JSON.parse(String(row.result)) as TaskResult);
  }

  private evaluate(root: WorkspaceTurn): TaskResult | undefined {
    const initial = this.waits.outcome(root);
    if (!initial) return;
    const issues = new Map<string, MainNodeCompletion['issues'][number]>();
    const recoveredRejections = new Set<string>();
    const managedTargets = new Set<string>();
    const visited = new Set<string>();
    let final = { sessionId: root.sessionId, turnId: root.turnId, finishedAt: initial.finishedAt, seq: 0 };
    let finishedAt = initial.finishedAt;
    let finalFailed = false;
    let resumeFailed = false;

    const isObserver = (origin: WorkspaceTurn, { sessionId, turnId, workspaceId }: TurnWaitResult) => {
      if (!sessionId || !turnId) return false;
      const owner = dispatchOwner(this.db, { workspaceId, sessionId, turnId });
      return !!owner && (owner.workspaceId !== origin.workspaceId || owner.sessionId !== origin.sessionId);
    };
    const checkTarget = (origin: WorkspaceTurn, target: DispatchTarget) => {
      const result = this.dispatchResult(target);
      if (isObserver(origin, result)) return { ...result, status: 'completed' as const, finishedAt: undefined };
      const { status, sessionId, turnId, finishedAt: ended } = result;
      if (!isTerminalTurnWait(status)) return;
      finishedAt = Math.max(finishedAt, ended ?? target.rejectedAt ?? 0);
      if (status !== 'completed') {
        const key =
          sessionId && turnId ? `${target.workspaceId}:${sessionId}:${turnId}` : requestKey(target);
        issues.set(key, {
          workspaceId: target.workspaceId,
          requestId: target.requestId,
          status,
          ...(sessionId && { sessionId }),
          ...(turnId && { turnId }),
        });
      }
      return result;
    };
    const checkTurn = (turn: WorkspaceTurn): boolean => {
      const turnKey = address(turn).join(':');
      if (visited.has(turnKey)) return true;
      visited.add(turnKey);
      const dispatches = this.dispatches(turn);
      const batches = this.managed.notificationBatches(turn);
      const selected = new Set(batches.flatMap(({ targets }) => targets.map(requestKey)));
      for (const key of selected) managedTargets.add(key);

      const deliveredRetries: Dispatch[] = [];
      const latestManagedCreate = new Map<string, number>();
      for (const dispatch of dispatches) {
        const result = checkTarget(turn, dispatch);
        if (!result) return false;
        if (
          result.deliveryState !== 'succeeded' ||
          !result.sessionId ||
          !result.turnId ||
          result.finishedAt === undefined
        )
          continue;
        if (dispatch.retryOf && result.sessionId === dispatch.appendSessionId)
          deliveredRetries.push(dispatch);
        if (dispatch.appendSessionId === null && selected.has(requestKey(dispatch)))
          latestManagedCreate.set(dispatch.workspaceId, dispatch.seq);
      }
      if (deliveredRetries.length) {
        const byRequest = new Map(dispatches.map((dispatch) => [requestKey(dispatch), dispatch]));
        for (const retry of deliveredRetries) {
          let prior = retry.retryOf;
          while (prior) {
            const key = requestKey({ workspaceId: retry.workspaceId, requestId: prior });
            if (recoveredRejections.has(key) || issues.get(key)?.status !== 'delivery_failed')
              break;
            recoveredRejections.add(key);
            prior = byRequest.get(key)?.retryOf ?? null;
          }
        }
      }
      if (latestManagedCreate.size) {
        for (const dispatch of dispatches) {
          const laterCreate = latestManagedCreate.get(dispatch.workspaceId);
          if (!dispatch.appendSessionId || laterCreate === undefined || dispatch.seq >= laterCreate)
            continue;
          const key = requestKey(dispatch);
          const issue = issues.get(key);
          if (issue?.status === 'delivery_failed' && !issue.turnId) recoveredRejections.add(key);
        }
      }
      for (const batch of batches) {
        const targets = batch.targets.filter((target) => !isObserver(turn, this.dispatchResult(target)));
        if (!targets.length) continue;
        if (batch.state === 'waiting' || !targets.every((target) => checkTarget(turn, target))) return false;
        if (batch.state === 'cancelled') resumeFailed = true;
        for (const resume of batch.resumes) {
          const next = this.waits.snapshot({
            workspaceId: turn.workspaceId,
            requestId: resume.requestId,
          });
          const finalResume = resume.reason === 'all_terminal';
          if (
            next.sessionId === resume.sessionId &&
            next.turnId &&
            (next.status === 'completed' ||
              next.status === 'failed' ||
              next.status === 'interrupted')
          ) {
            const ended = next.finishedAt!;
            finishedAt = Math.max(finishedAt, ended);
            if (finalResume) {
              finalFailed ||= next.status !== 'completed';
              if (
                !final.seq ||
                ended > final.finishedAt ||
                (ended === final.finishedAt && resume.seq > final.seq)
              )
                final = { sessionId: resume.sessionId, turnId: next.turnId, finishedAt: ended, seq: resume.seq };
            }
            if (!checkTurn({ workspaceId: next.workspaceId, sessionId: resume.sessionId, turnId: next.turnId })) return false;
          } else if (
            next.status === 'delivery_failed' ||
            next.status === 'cancelled' ||
            resume.state === 'failed' ||
            (batch.state === 'cancelled' && resume.state === 'pending')
          ) {
            if (finalResume) resumeFailed = true;
          } else {
            return false;
          }
        }
      }
      return true;
    };
    if (!checkTurn(root)) return;
    // A target explicitly selected by any reached batch remains part of the result.
    for (const key of recoveredRejections) {
      if (!managedTargets.has(key)) issues.delete(key);
    }
    return {
      turnId: final.turnId,
      ...(final.sessionId !== root.sessionId && { origin: { sessionId: root.sessionId, turnId: root.turnId } }),
      finishedAt,
      failed:
        (final.seq ? finalFailed : initial.status !== 'completed') ||
        resumeFailed ||
        issues.size > 0,
      issueCount: issues.size,
      issues: [...issues.values()].slice(0, 8),
      ...(resumeFailed ? { resumeFailed: true as const } : {}),
    };
  }
}
