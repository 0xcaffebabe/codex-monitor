import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { MainNodeMergeReceipt, MainNodeMergeRequest, MainNodeTarget } from '../src/control-types.js';
import { appendAudit } from './audit.js';
import type { Identity } from './authorization.js';
import { OperationError, type OperationActor } from './http/operation.js';

type Scope = Pick<MainNodeTarget, 'workspaceId' | 'projectId' | 'projectPath'>;
type Transfer = MainNodeMergeRequest & { recipientId: string };
type Edge = Pick<Transfer, 'sourceId' | 'recipientId'>;
type DeliveryState = MainNodeMergeReceipt['delivery']['state'];
type Delivery = Transfer & {
  actorId: string; deviceId: string; deliveryId: string; attachmentId: string;
  deliveryState: DeliveryState; attempted: number; error: string | null;
};

const scopeValues = ({ workspaceId, projectId, projectPath }: Scope) =>
  [workspaceId, projectId, projectPath] as const;
const scopeWhere = 'm.workspace_id=? AND m.project_id=? AND m.project_path=?';

/** Maps current responsibility without changing any original session or turn address. */
export class MainNodeOwnership {
  private managers = new Map<string, string>();
  private sources = new Map<string, string[]>();
  private directSources = new Map<string, string[]>();

  constructor(readonly workspaceId: string, edges: Edge[]) {
    const next = new Map(edges.map(({ sourceId, recipientId }) => [sourceId, recipientId]));
    for (const { sourceId, recipientId } of edges) {
      const direct = this.directSources.get(recipientId) ?? [];
      direct.push(sourceId);
      this.directSources.set(recipientId, direct);
      const path = new Set<string>();
      let current = sourceId;
      while (next.has(current) && !this.managers.has(current)) {
        if (path.has(current)) throw new Error('Main Node ownership contains a cycle');
        path.add(current);
        current = next.get(current)!;
      }
      const manager = this.managerOf(current);
      for (const source of path) {
        this.managers.set(source, manager);
        const group = this.sources.get(manager) ?? [];
        group.push(source);
        this.sources.set(manager, group);
      }
    }
  }

  managerOf(sessionId: string) {
    return this.managers.get(sessionId) ?? sessionId;
  }

  origins(managerId: string) {
    return this.managers.has(managerId) ? [] : [managerId, ...(this.sources.get(managerId) ?? [])];
  }

  lineage(sessionId: string) {
    const origins = [sessionId];
    for (const origin of origins) origins.push(...(this.directSources.get(origin) ?? []));
    return origins;
  }

  get hasTransfers() {
    return this.managers.size > 0;
  }

  hidesExecution(originId: string, workspaceId: string, sessionId: string) {
    return workspaceId === this.workspaceId &&
      (this.managers.has(sessionId) || (originId !== sessionId && this.managerOf(originId) === sessionId));
  }
}

const latestDelivery = `SELECT m.request_id AS requestId, m.source_id AS sourceId,
  m.recipient_id AS recipientId, m.actor_id AS actorId, d.device_id AS deviceId,
  d.delivery_id AS deliveryId, d.attachment_id AS attachmentId, d.state AS deliveryState, d.attempted, d.error
  FROM main_node_merges m JOIN main_node_merge_deliveries d ON d.seq=(
    SELECT max(seq) FROM main_node_merge_deliveries WHERE request_id=m.request_id
  )`;

export class MainNodeMerges {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS main_node_merges (
      request_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
      project_path TEXT NOT NULL, source_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
      actor_id TEXT NOT NULL, merged_at INTEGER NOT NULL,
      CHECK(source_id<>recipient_id), UNIQUE(workspace_id, project_id, project_path, source_id)
    );
    CREATE TABLE IF NOT EXISTS main_node_merge_deliveries (
      seq INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES main_node_merges(request_id),
      device_id TEXT NOT NULL, delivery_id TEXT NOT NULL UNIQUE, attachment_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','queued','succeeded','failed','unknown')),
      attempted INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, error TEXT
    );
    CREATE INDEX IF NOT EXISTS main_node_merge_delivery_attempts ON main_node_merge_deliveries(request_id, seq);
    CREATE INDEX IF NOT EXISTS main_node_merge_delivery_due ON main_node_merge_deliveries(retry_at)
      WHERE state IN ('pending','queued');`);
  }

  ownership(target: Scope) {
    const rows = this.db.prepare(`SELECT source_id AS sourceId, recipient_id AS recipientId
      FROM main_node_merges m WHERE ${scopeWhere} ORDER BY merged_at, rowid`).all(...scopeValues(target)) as Edge[];
    return new MainNodeOwnership(target.workspaceId, rows);
  }

  checkTransfer(target: Scope, { sourceId, recipientId }: Edge) {
    if (sourceId === recipientId) throw new OperationError('请另选一个主会话。', 400);
    const ownership = this.ownership(target);
    if (ownership.managerOf(sourceId) !== sourceId)
      throw new OperationError('所选主会话已被接手，请刷新列表后再试。', 409);
    if (ownership.managerOf(recipientId) !== recipientId)
      throw new OperationError('当前主会话已交接，请打开实际负责会话后重试。', 409);
    const origins = ownership.origins(sourceId);
    if (this.db.prepare(`${latestDelivery} WHERE ${scopeWhere}
      AND m.recipient_id IN (SELECT value FROM json_each(?)) AND d.state IN ('pending','queued') LIMIT 1`)
      .get(...scopeValues(target), JSON.stringify(origins)))
      throw new OperationError('来源还有交接消息待发送。请等该消息的发送回执进入终态，再重试接手。', 409, 5);
    return origins;
  }

  replay(target: Scope, input: Transfer, actorId: string) {
    const existing = this.db.prepare(`SELECT request_id FROM main_node_merges WHERE request_id=?`).get(input.requestId);
    if (!existing) return;
    const transfer = this.find(target, input.requestId, actorId);
    if (!transfer || transfer.sourceId !== input.sourceId || transfer.recipientId !== input.recipientId)
      throw new OperationError('接手请求 ID 已使用，请重新选择后重试。', 409);
    return transfer;
  }

  commit(target: Scope, input: Transfer, actor: OperationActor, attachmentId: string,
    checkResumes: (origins: string[]) => void,
  ) {
    return this.transaction(() => {
      const prior = this.replay(target, input, actor.identity.user.id);
      if (prior) return prior;
      const origins = this.checkTransfer(target, input);
      checkResumes(origins);
      this.db.prepare('INSERT INTO main_node_merges VALUES(?,?,?,?,?,?,?,?)').run(
        input.requestId, ...scopeValues(target), input.sourceId, input.recipientId,
        actor.identity.user.id, Date.now(),
      );
      this.addDelivery(input.requestId, actor.identity.sessionId, attachmentId);
      appendAudit(this.db, 'main_node_session_merged', actor.identity.user.username, actor.ip);
      return this.find(target, input.requestId, actor.identity.user.id)!;
    });
  }

  find(target: Scope, requestId: string, actorId: string) {
    return this.db.prepare(`${latestDelivery} WHERE ${scopeWhere} AND m.request_id=? AND m.actor_id=?`)
      .get(...scopeValues(target), requestId, actorId) as Delivery | undefined;
  }

  outstanding(target: Scope, recipientId: string, actorId: string) {
    return this.db.prepare(`${latestDelivery} WHERE ${scopeWhere} AND m.recipient_id=? AND m.actor_id=?
      AND d.state IN ('pending','failed','unknown') ORDER BY m.merged_at DESC,m.rowid DESC LIMIT 1`)
      .get(...scopeValues(target), recipientId, actorId) as Delivery | undefined;
  }

  receipt(target: Scope, { requestId, sourceId, recipientId, deliveryId, deliveryState, error }: Delivery): MainNodeMergeReceipt {
    return {
      requestId, sourceId, recipientId,
      managerId: this.ownership(target).managerOf(sourceId),
      delivery: { requestId: deliveryId, state: deliveryState, ...(error && { error }) },
    };
  }

  retry(target: Scope, previous: Delivery, actor: Identity, attachmentId: string) {
    return this.transaction(() => {
      const current = this.find(target, previous.requestId, actor.user.id);
      if (!current || current.deliveryId !== previous.deliveryId || current.deliveryState !== 'failed')
        throw new OperationError('交接回执已有更新，请刷新后再试。', 409);
      if (this.ownership(target).managerOf(previous.sourceId) !== previous.recipientId)
        throw new OperationError('任务已交接到另一主会话，请从当前负责会话跟进。', 409);
      this.addDelivery(previous.requestId, actor.sessionId, attachmentId);
      return this.find(target, previous.requestId, actor.user.id)!;
    });
  }

  private addDelivery(requestId: string, deviceId: string, attachmentId: string) {
    this.db.prepare(`INSERT INTO main_node_merge_deliveries
      (request_id,device_id,delivery_id,attachment_id) VALUES(?,?,?,?)`)
      .run(requestId, deviceId, randomUUID(), attachmentId);
  }

  due(target: Scope) {
    return this.db.prepare(`${latestDelivery} WHERE ${scopeWhere}
      AND d.state IN ('pending','queued') AND d.retry_at<=? ORDER BY d.retry_at,d.seq LIMIT 4`)
      .all(...scopeValues(target), Date.now()) as Delivery[];
  }

  record({ deliveryId }: Delivery, state: DeliveryState, error?: string) {
    this.db.prepare(`UPDATE main_node_merge_deliveries SET state=?,error=?,retry_at=?
      WHERE delivery_id=? AND state IN ('pending','queued')`)
      .run(state, error ?? null, Date.now() + 5000, deliveryId);
  }

  markAttempted({ deliveryId }: Delivery) {
    return !!this.db.prepare(`UPDATE main_node_merge_deliveries SET attempted=1
      WHERE delivery_id=? AND state='pending'`).run(deliveryId).changes;
  }

  activeActor({ actorId, deviceId }: Delivery): Identity | null {
    const row = this.db.prepare(`SELECT s.expires_at AS expiresAt, u.username FROM sessions s
      JOIN users u ON u.id=s.user_id
      WHERE s.id=? AND s.user_id=? AND s.expires_at>? AND u.role='admin'`)
      .get(deviceId, actorId, Date.now()) as { expiresAt: number; username: string } | undefined;
    return row ? {
      sessionId: deviceId, expiresAt: row.expiresAt, user: { id: actorId, username: row.username, role: 'admin' },
    } : null;
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
