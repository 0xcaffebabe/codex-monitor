import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MainNodeTarget } from '../../src/control-types.js';
import type { Identity } from '../authorization.js';
import { OperationError } from '../http/operation.js';
import { logger } from '../logger.js';
import {
  managedWaitFingerprint,
  type MainNodeResumeInput,
  type ManagedWaitInput,
  type ManagedWaitStatus,
} from './managed-protocol.js';
import { isTerminalTurnWait, type TurnWaitResult, type TurnWaitTarget, type WorkspaceTurn } from './protocol.js';
import type { TurnWaits } from './service.js';

type Resume = ManagedWaitStatus['resumes'][number];
type BatchError = NonNullable<ManagedWaitStatus['error']>;
type Origin = ManagedWaitStatus['origin'] &
  Pick<MainNodeTarget, 'revision' | 'projectPath'> & {
    credentialId: string;
  };
type Batch = Origin & {
  batchId: string;
  fingerprint: string;
  state: ManagedWaitStatus['state'];
  error: BatchError | null;
};
type Delivery = Resume & MainNodeResumeInput & { batchId: string };
type Attempt = {
  state: Extract<Resume['state'], 'queued' | 'sent' | 'failed' | 'unknown'> | 'retry';
  error?: string;
};
type Services = {
  target: () => MainNodeTarget | null;
  manager?: (target: MainNodeTarget, sessionId: string) => string;
  ownsTarget?: (target: MainNodeTarget, origin: WorkspaceTurn, result: TurnWaitResult) => boolean;
  identity: (credentialId: string) => Identity | null;
  reserve: (workspaceId: string, requestId: string) => boolean;
  deliver: (
    workspaceId: string,
    input: MainNodeResumeInput,
    authorize: () => Identity | null,
    signal: AbortSignal,
  ) => Promise<Attempt>;
};

const activeResumes = "('pending','checking','queued')";
const maxActiveBatches = 128;
const batchColumns = `b.batch_id AS batchId, b.credential_id AS credentialId,
  b.workspace_id AS workspaceId, b.session_id AS sessionId, b.turn_id AS turnId,
  b.revision, b.project_path AS projectPath, b.state, b.error, b.fingerprint`;

function resumePrompt(
  batchId: string,
  requestId: string,
  reason: Resume['reason'],
  requests: TurnWaitTarget[],
) {
  const notice = {
    type: 'codex_monitor.main_node_resume',
    version: 1,
    batchId,
    requestId,
    reason,
    requests,
  };
  const snapshot = '请立即用 codex_monitor_get_turn_wait 和此 batchId 读取当前批次快照。';
  const instructions = reason === 'blocked'
    ? [
        '按 workspaceId、sessionId、turnId 和 blocker.kind 核对具体阻塞。',
        '遇到分工、共享资源或交接冲突，先在已有授权内敲定分工，用 codex_monitor_append_message 分别通知受影响的原有子会话，并逐一确认投递回执。回执不明时用 codex_monitor_get_request_receipt 核对原请求。',
        '确需用户审批或补充信息时，说明具体子会话及待处理事项，引导用户从 Main Node 的原执行记录打开该会话。',
        '用 codex_monitor_read_turn 按精确轮次读取并汇总已完成结果，继续本轮能独立完成的步骤，随后尽快结束本轮。原批次仍由 Server 托管，整批终态时会自动续跑。',
      ].join('')
    : '请用 codex_monitor_read_turn 按精确轮次读取并汇总完成、失败和中断结果，同时报告投递失败或取消的项目。';
  return `${JSON.stringify(notice)}\n${snapshot}${instructions}`;
}

export class ManagedTurnWaits {
  private readonly shutdown = new AbortController();
  private readonly unsubscribe;
  private readonly timer;
  private readonly deliveries = new Map<string, AbortController>();
  private busy?: Promise<void>;
  private scheduled = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly waits: Pick<TurnWaits, 'snapshot' | 'tracks' | 'begin' | 'subscribe'>,
    private readonly services: Services,
    pollMs: number,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS managed_turn_batches (
      batch_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL, project_path TEXT NOT NULL, revision TEXT NOT NULL,
      credential_id TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, error TEXT
    );
    CREATE TABLE IF NOT EXISTS managed_turn_targets (
      batch_id TEXT NOT NULL REFERENCES managed_turn_batches(batch_id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL, request_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      PRIMARY KEY (batch_id, workspace_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS managed_turn_target_workspace ON managed_turn_targets(workspace_id, batch_id);
    CREATE TABLE IF NOT EXISTS managed_turn_blockers (
      batch_id TEXT NOT NULL REFERENCES managed_turn_batches(batch_id) ON DELETE CASCADE,
      blocker_key TEXT NOT NULL, PRIMARY KEY (batch_id, blocker_key)
    );
    CREATE TABLE IF NOT EXISTS managed_turn_resumes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT UNIQUE NOT NULL,
      batch_id TEXT NOT NULL REFERENCES managed_turn_batches(batch_id) ON DELETE CASCADE,
      reason TEXT NOT NULL, state TEXT NOT NULL, prompt TEXT NOT NULL,
      retry_at INTEGER NOT NULL DEFAULT 0, error TEXT, delivery_session_id TEXT
    );
    CREATE INDEX IF NOT EXISTS managed_turn_resume_batches ON managed_turn_resumes(batch_id, seq);
    CREATE INDEX IF NOT EXISTS managed_turn_resume_due ON managed_turn_resumes(retry_at, seq)
      WHERE state IN ${activeResumes};
    CREATE INDEX IF NOT EXISTS managed_turn_resume_stopped ON managed_turn_resumes(batch_id)
      WHERE state='superseded' AND error='user_stopped';
    CREATE UNIQUE INDEX IF NOT EXISTS managed_turn_final_resume ON managed_turn_resumes(batch_id)
      WHERE reason='all_terminal';
    CREATE INDEX IF NOT EXISTS managed_turn_origin ON managed_turn_batches(workspace_id, session_id, turn_id);
    CREATE TABLE IF NOT EXISTS managed_turn_stops (
      workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      PRIMARY KEY (workspace_id, session_id, turn_id)
    );
    CREATE TABLE IF NOT EXISTS managed_turn_notification_batches (
      batch_id TEXT PRIMARY KEY REFERENCES managed_turn_batches(batch_id) ON DELETE CASCADE
    );`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('managed_turn_resumes') WHERE name='delivery_session_id'").get())
      db.exec('ALTER TABLE managed_turn_resumes ADD COLUMN delivery_session_id TEXT');
    this.reconcileReceipts();
    this.unsubscribe = this.waits.subscribe((workspaceId) => this.changed(workspaceId));
    for (const batch of this.waitingBatches()) this.evaluate(batch);
    this.timer = setInterval(() => this.kick(), Math.max(500, Math.min(pollMs, 2000)));
    this.timer.unref();
    this.kick();
  }

  register(input: ManagedWaitInput, origin: Origin) {
    const fingerprint = managedWaitFingerprint(input);
    const existing = this.batch(input.batchId);
    if (existing) {
      if (
        existing.workspaceId !== origin.workspaceId ||
        existing.sessionId !== origin.sessionId ||
        existing.credentialId !== origin.credentialId ||
        existing.revision !== origin.revision ||
        existing.fingerprint !== fingerprint
      )
        return {
          code: 'REQUEST_ID_CONFLICT',
          message: '该批次 ID 已用于其他来源或投递目标。',
        } as const;
      return this.status(existing.batchId)!;
    }
    if (this.db.prepare(`SELECT 1 FROM managed_turn_stops WHERE workspace_id=? AND session_id=? AND turn_id=?`)
      .get(origin.workspaceId, origin.sessionId, origin.turnId))
      return { code: 'CONFLICT', message: '该主会话轮次已停止，不能再登记托管续跑。' } as const;
    for (const target of input.requests) {
      if (!this.waits.tracks(target))
        return {
          code: 'NOT_FOUND',
          message: '批次中有尚未登记的 MCP 投递。请核对原工作空间和请求 ID。',
        } as const;
      const item = this.waits.snapshot(target);
      if (target.workspaceId === origin.workspaceId && item.sessionId === origin.sessionId)
        return { code: 'INVALID_ARGUMENT', message: '托管等待的目标需为其他会话。' } as const;
      const current = this.services.target();
      if (current && this.services.ownsTarget?.(current, origin, item) === false)
        return { code: 'INVALID_ARGUMENT', message: '该执行轮次由发起派发的主会话负责，当前会话可查看轮次。' } as const;
    }
    const active = this.db
      .prepare(
        `SELECT count(*) AS count FROM managed_turn_batches b
      WHERE state='waiting' OR (state='ready' AND EXISTS (
        SELECT 1 FROM managed_turn_resumes r WHERE r.batch_id=b.batch_id AND r.state IN ${activeResumes}
      ))`,
      )
      .get();
    if (Number(active?.count) >= maxActiveBatches)
      return { code: 'BUSY', message: 'Server 正在处理过多托管批次，请稍后重试。' } as const;
    const batch: Batch = {
      ...origin,
      batchId: input.batchId,
      fingerprint,
      state: 'waiting',
      error: null,
    };
    this.transaction(() => {
      this.db
        .prepare(`INSERT INTO managed_turn_batches VALUES (?,?,?,?,?,?,?,?,'waiting',NULL)`)
        .run(
          batch.batchId,
          origin.workspaceId,
          origin.sessionId,
          origin.turnId,
          origin.projectPath,
          origin.revision,
          origin.credentialId,
          fingerprint,
        );
      const insert = this.db.prepare('INSERT INTO managed_turn_targets VALUES (?,?,?,?)');
      input.requests.forEach(({ workspaceId, requestId }, i) =>
        insert.run(batch.batchId, workspaceId, requestId, i),
      );
      this.db.prepare('INSERT INTO managed_turn_notification_batches VALUES (?)').run(batch.batchId);
      this.schedule(
        batch,
        input.requests,
        input.requests.map((target) => this.waits.snapshot(target)),
      );
    });
    this.kick();
    return this.status(batch.batchId)!;
  }

  stop({ workspaceId, sessionId, turnId }: WorkspaceTurn) {
    const current = this.services.target();
    if (current?.workspaceId !== workspaceId) return;
    const cancelled: string[] = [];
    this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO managed_turn_stops VALUES (?,?,?)').run(workspaceId, sessionId, turnId);
      this.reconcileReceipts(workspaceId, sessionId);
      const batches = this.db.prepare(`SELECT ${batchColumns} FROM managed_turn_batches b
        WHERE b.workspace_id=? AND b.state<>'cancelled' AND (b.state='waiting' OR EXISTS (
          SELECT 1 FROM managed_turn_resumes r WHERE r.batch_id=b.batch_id AND r.state IN ${activeResumes}
        ))`).all(workspaceId) as Batch[];
      const stopResumes = this.db.prepare(`UPDATE managed_turn_resumes SET state='superseded',error='user_stopped'
        WHERE batch_id=? AND state IN ${activeResumes} AND coalesce(delivery_session_id,?)=?`);
      for (const batch of batches) {
        const manager = this.services.manager?.(current, batch.sessionId) ?? batch.sessionId;
        const stopped = stopResumes.run(batch.batchId, manager, sessionId);
        if (stopped.changes || (batch.state === 'waiting' && manager === sessionId)) {
          this.cancel(batch, 'user_stopped');
          cancelled.push(batch.batchId);
        }
      }
    });
    for (const batchId of cancelled) this.deliveries.get(batchId)?.abort();
  }

  private reconcileReceipts(workspaceId?: string, stoppingSessionId?: string) {
    const scope = stoppingSessionId
      ? "r.state IN ('checking','queued') AND coalesce(r.delivery_session_id,b.session_id)=?"
      : "r.state='superseded' AND r.error='user_stopped' AND w.delivery_state<>'cancelled'";
    this.db.prepare(`UPDATE managed_turn_resumes AS r SET
        state=CASE w.delivery_state WHEN 'succeeded' THEN 'sent' WHEN 'unknown' THEN 'unknown' ELSE 'failed' END,
        error=CASE WHEN w.delivery_state<>'succeeded' THEN 'delivery_' || w.delivery_state END
      FROM managed_turn_batches b JOIN turn_wait_requests w ON w.workspace_id=b.workspace_id
      WHERE r.batch_id=b.batch_id AND r.request_id=w.request_id AND ${scope}
        AND w.delivery_state IN ('succeeded','unknown','failed','cancelled') AND (? IS NULL OR b.workspace_id=?)`)
      .run(...(stoppingSessionId ? [stoppingSessionId] : []), workspaceId ?? null, workspaceId ?? null);
  }

  notificationBatches({ workspaceId, sessionId, turnId }: WorkspaceTurn) {
    const batches = this.db.prepare(`SELECT b.batch_id AS batchId,b.state FROM managed_turn_batches b
      JOIN managed_turn_notification_batches n USING (batch_id)
      WHERE b.workspace_id=? AND b.session_id=? AND b.turn_id=?`)
      .all(workspaceId, sessionId, turnId) as Pick<Batch, 'batchId' | 'state'>[];
    const resumes = this.db.prepare(`SELECT seq,request_id AS requestId,reason,state,
      coalesce(delivery_session_id, ?) AS sessionId
      FROM managed_turn_resumes WHERE batch_id=? AND state<>'superseded' ORDER BY seq`);
    return batches.map(({ batchId, state }) => ({
      state,
      targets: this.targets(batchId),
      resumes: resumes.all(sessionId, batchId) as (Pick<Resume, 'requestId' | 'reason' | 'state'> & {
        seq: number; sessionId: string;
      })[],
    }));
  }

  notificationOrigin(turn: WorkspaceTurn, requestId: string) {
    return this.db.prepare(`SELECT b.workspace_id AS workspaceId,b.session_id AS sessionId,b.turn_id AS turnId
      FROM managed_turn_resumes r
      JOIN managed_turn_batches b USING (batch_id)
      JOIN managed_turn_notification_batches n USING (batch_id)
      WHERE r.request_id=? AND b.workspace_id=? AND coalesce(r.delivery_session_id,b.session_id)=?`)
      .get(requestId, turn.workspaceId, turn.sessionId) as WorkspaceTurn | undefined;
  }

  assertMergeReady(target: MainNodeTarget, origins: string[]) {
    const unsettled = this.db.prepare(`
      SELECT r.request_id AS requestId,r.state
      FROM managed_turn_resumes r JOIN managed_turn_batches b USING (batch_id)
      LEFT JOIN turn_wait_requests w ON w.workspace_id=b.workspace_id AND w.request_id=r.request_id
      WHERE b.workspace_id=? AND b.project_path=? AND b.revision=? AND b.state<>'cancelled'
        AND b.session_id IN (SELECT value FROM json_each(?)) AND r.state IN ('checking','queued')
        AND coalesce(w.delivery_state,'') NOT IN ('succeeded','failed','cancelled','unknown')
      ORDER BY r.seq LIMIT 1
    `).get(target.workspaceId, target.projectPath, target.revision, JSON.stringify(origins));
    if (!unsettled) return;
    const status = unsettled.state === 'queued' ? '已排队' : '正在核对投递';
    throw new OperationError(
      '来源的托管续跑 ' + String(unsettled.requestId) + ' ' + status + '。请等原请求回执确认发送、失败或取消后重试。',
      409, 5,
    );
  }

  overviewWaiting(target: MainNodeTarget, ids: string[]) {
    const rows = this.db.prepare(`
      SELECT DISTINCT b.session_id AS parentId, t.workspace_id AS workspaceId, r.session_id AS sessionId, r.turn_id AS turnId
      FROM managed_turn_batches b
      JOIN managed_turn_targets t USING (batch_id)
      JOIN turn_wait_requests r ON r.workspace_id=t.workspace_id AND r.request_id=t.request_id
      WHERE b.workspace_id=? AND b.revision=? AND b.project_path=? AND b.state='waiting'
        AND b.session_id IN (SELECT value FROM json_each(?))
        AND r.delivery_state='succeeded' AND r.session_id IS NOT NULL AND r.turn_id IS NOT NULL
    `).all(target.workspaceId, target.revision, target.projectPath, JSON.stringify(ids)) as (
      { parentId: string; workspaceId: string; sessionId: string; turnId: string }
    )[];
    const waiting = new Map<string, Set<string>>();
    for (const { parentId, workspaceId, sessionId, turnId } of rows) {
      if (!waiting.has(parentId)) waiting.set(parentId, new Set());
      waiting.get(parentId)!.add(`${workspaceId}:${sessionId}:${turnId}`);
    }
    return waiting;
  }

  status(batchId: string): ManagedWaitStatus | undefined {
    const batch = this.batch(batchId);
    if (!batch) return;
    const { workspaceId, sessionId, turnId } = batch;
    const resumes = this.db
      .prepare(
        `SELECT request_id AS requestId, reason, state, error
      FROM managed_turn_resumes WHERE batch_id=? ORDER BY seq DESC LIMIT 16`,
      )
      .all(batchId)
      .reverse() as (Omit<Resume, 'error'> & { error: string | null })[];
    return {
      batchId,
      condition: 'all',
      state: batch.state,
      error: batch.error ?? undefined,
      origin: { workspaceId, sessionId, turnId },
      results: this.targets(batchId).map((target) => this.waits.snapshot(target)),
      resumes: resumes.map((resume) => ({ ...resume, error: resume.error ?? undefined })),
    };
  }

  authorizeResume(workspaceId: string, sessionId: string, requestId: string, userId: string) {
    if (this.shutdown.signal.aborted) return false;
    const batch = this.db
      .prepare(
        `SELECT ${batchColumns} FROM managed_turn_batches b
      JOIN managed_turn_resumes r USING (batch_id)
      WHERE r.request_id=? AND r.state IN ('checking','queued')
        AND b.workspace_id=? AND coalesce(r.delivery_session_id,b.session_id)=? AND b.state<>'cancelled'`,
      )
      .get(requestId, workspaceId, sessionId) as Batch | undefined;
    return !!batch && this.authorize(batch)?.user.id === userId;
  }

  private authorize(batch: Batch): Identity | null {
    const target = this.services.target();
    if (target?.workspaceId !== batch.workspaceId || target.revision !== batch.revision)
      return null;
    return this.services.identity(batch.credentialId);
  }

  private batch(batchId: string) {
    return this.db
      .prepare(`SELECT ${batchColumns} FROM managed_turn_batches b WHERE b.batch_id=?`)
      .get(batchId) as Batch | undefined;
  }

  private targets(batchId: string) {
    return this.db
      .prepare(
        `SELECT workspace_id AS workspaceId, request_id AS requestId
      FROM managed_turn_targets WHERE batch_id=? ORDER BY ordinal`,
      )
      .all(batchId) as TurnWaitTarget[];
  }

  private waitingBatches(workspaceId?: string) {
    return this.db
      .prepare(
        `SELECT ${batchColumns} FROM managed_turn_batches b WHERE state='waiting'
      ${workspaceId === undefined ? '' : 'AND EXISTS (SELECT 1 FROM managed_turn_targets t WHERE t.batch_id=b.batch_id AND t.workspace_id=?)'}`,
      )
      .all(...(workspaceId === undefined ? [] : [workspaceId])) as Batch[];
  }

  private transaction(run: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private changed(workspaceId: string) {
    this.reconcileReceipts(workspaceId);
    for (const batch of this.waitingBatches(workspaceId)) this.evaluate(batch);
    this.kick();
  }

  private evaluate(batch: Batch) {
    if (!this.authorize(batch)) return this.cancel(batch);
    const results = this.ownedTargets(batch);
    if (!results.length) return this.cancel(batch, 'not_execution_owner');
    if (
      !results.every(({ status }) => isTerminalTurnWait(status)) &&
      !results.some(({ status }) => status === 'blocked')
    )
      return;
    const targets = results.map(({ workspaceId, requestId }) => ({ workspaceId, requestId }));
    this.transaction(() => this.schedule(batch, targets, results));
  }

  private ownedTargets(batch: Batch) {
    const current = this.services.target();
    return this.targets(batch.batchId).map((target) => this.waits.snapshot(target)).filter(
      (result) => !current || this.services.ownsTarget?.(current, batch, result) !== false,
    );
  }

  private schedule(batch: Batch, targets: TurnWaitTarget[], results: TurnWaitResult[]) {
    const allTerminal = results.every(({ status }) => isTerminalTurnWait(status));
    if (allTerminal) {
      // An attempted delivery may already have a Client receipt. Reconcile it in order.
      this.db
        .prepare(
          `UPDATE managed_turn_resumes SET state='superseded'
        WHERE batch_id=? AND state='pending' AND reason='blocked'`,
        )
        .run(batch.batchId);
      this.db
        .prepare("UPDATE managed_turn_batches SET state='ready' WHERE batch_id=?")
        .run(batch.batchId);
    } else {
      const mark = this.db.prepare('INSERT OR IGNORE INTO managed_turn_blockers VALUES (?,?)');
      let fresh = false;
      for (const { workspaceId, sessionId, turnId, status, blocker } of results) {
        if (status !== 'blocked' || !blocker || !sessionId || !turnId) continue;
        const key = JSON.stringify([workspaceId, sessionId, turnId, blocker.kind, blocker.id]);
        if (mark.run(batch.batchId, key).changes) fresh = true;
      }
      if (!fresh) return;
    }
    const reason = allTerminal ? 'all_terminal' : 'blocked';
    const requestId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO managed_turn_resumes (batch_id, request_id, reason, state, prompt)
      VALUES (?,?,?,'pending',?)`,
      )
      .run(
        batch.batchId,
        requestId,
        reason,
        resumePrompt(batch.batchId, requestId, reason, targets),
      );
  }

  private cancel(batch: Batch, reason?: BatchError) {
    const error = reason ?? (this.services.identity(batch.credentialId)
      ? 'main_node_changed'
      : 'credential_revoked');
    this.db
      .prepare("UPDATE managed_turn_batches SET state='cancelled',error=? WHERE batch_id=?")
      .run(error, batch.batchId);
  }

  private kick() {
    if (this.shutdown.signal.aborted || this.busy || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.shutdown.signal.aborted) return;
      this.busy = this.deliverDue()
        .catch((error) => {
          logger.warn(
            '托管等待暂时无法处理：',
            error instanceof Error ? error.message : String(error),
          );
        })
        .finally(() => {
          this.busy = undefined;
        });
    });
  }

  private async deliverDue() {
    for (const batch of this.waitingBatches()) if (!this.authorize(batch)) this.cancel(batch);
    const due = this.db
      .prepare(
        `SELECT r.request_id AS requestId, r.batch_id AS batchId,
        r.reason, r.state, r.prompt, coalesce(r.delivery_session_id,b.session_id) AS sessionId, b.project_path AS projectPath
      FROM managed_turn_resumes r JOIN managed_turn_batches b USING (batch_id)
      WHERE b.state<>'cancelled' AND r.state IN ${activeResumes} AND r.retry_at<=?
        AND NOT EXISTS (SELECT 1 FROM managed_turn_resumes earlier
          WHERE earlier.batch_id=r.batch_id AND earlier.seq<r.seq AND earlier.state IN ${activeResumes})
      ORDER BY r.retry_at, r.seq LIMIT 4`,
      )
      .all(Date.now()) as Omit<Delivery, 'nextTurn'>[];
    const attempts = await Promise.allSettled(
      due.map((delivery) => this.attempt({ ...delivery, nextTurn: true })),
    );
    for (const result of attempts)
      if (result.status === 'rejected')
        logger.warn(
          '托管续跑暂时无法投递：',
          result.reason instanceof Error ? result.reason.message : String(result.reason),
        );
  }

  private async attempt(delivery: Delivery) {
    const { requestId, projectPath, prompt, nextTurn, batchId } = delivery;
    const batch = this.batch(batchId)!;
    const authorize = () => (this.shutdown.signal.aborted ? null : this.authorize(batch));
    if (!authorize()) return this.cancel(batch);
    if (!this.ownedTargets(batch).length) return this.cancel(batch, 'not_execution_owner');
    const target = { workspaceId: batch.workspaceId, requestId };
    const snapshot = this.waits.snapshot(target);
    const receipt = snapshot.deliveryState;
    const persisted =
      receipt === 'succeeded'
        ? 'sent'
        : receipt === 'unknown'
          ? 'unknown'
          : receipt === 'failed' || receipt === 'cancelled'
            ? 'failed'
            : undefined;
    const update = this.db.prepare(
      `UPDATE managed_turn_resumes SET state=?,retry_at=?,error=? WHERE request_id=? AND state IN ${activeResumes}`,
    );
    if (persisted) {
      update.run(persisted, 0, persisted === 'sent' ? null : 'delivery_' + receipt, requestId);
      return;
    }
    if (snapshot.status === 'workspace_not_found') {
      update.run('failed', 0, 'workspace_not_found', requestId);
      return;
    }
    if (snapshot.status === 'offline') {
      update.run(delivery.state, Date.now() + 1000, null, requestId);
      return;
    }
    if (!this.services.reserve(batch.workspaceId, requestId)) {
      update.run('failed', 0, 'request_id_conflict', requestId);
      return;
    }
    const current = this.services.target();
    const sessionId = delivery.state === 'pending' && current
      ? this.services.manager?.(current, batch.sessionId) ?? batch.sessionId
      : delivery.sessionId;
    // Authorize the Client queue against the persisted request, including after restart.
    this.transaction(() => {
      this.waits.begin(target, sessionId);
      this.db.prepare(`UPDATE managed_turn_resumes SET state='checking',retry_at=?,error=NULL,
        delivery_session_id=? WHERE request_id=?`).run(Date.now() + 1000, sessionId, requestId);
    });
    const deliveryStop = new AbortController();
    this.deliveries.set(batchId, deliveryStop);
    let result: Attempt;
    try {
      result = await this.services.deliver(
        batch.workspaceId,
        { requestId, sessionId, projectPath, prompt, nextTurn },
        authorize,
        AbortSignal.any([this.shutdown.signal, deliveryStop.signal, AbortSignal.timeout(8000)]),
      );
    } finally {
      this.deliveries.delete(batchId);
    }
    if (this.shutdown.signal.aborted) return;
    if (this.batch(batchId)?.state === 'cancelled') {
      if (result.state === 'sent' || result.state === 'unknown')
        this.db.prepare(`UPDATE managed_turn_resumes SET state=?,error=?
          WHERE request_id=? AND state='superseded' AND error='user_stopped'`)
          .run(result.state, result.error ?? null, requestId);
      return;
    }
    if (!authorize()) return this.cancel(batch);
    const state = result.state === 'retry' ? 'checking' : result.state;
    update.run(
      state,
      Date.now() + (state === 'queued' ? 5000 : 1000),
      result.error ?? null,
      requestId,
    );
  }

  close() {
    this.shutdown.abort();
    this.unsubscribe();
    clearInterval(this.timer);
    return this.busy;
  }
}
