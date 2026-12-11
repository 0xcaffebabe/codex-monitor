import type { DatabaseSync } from 'node:sqlite';
import {
  TURN_WAIT_TIMEOUT_MS,
  type TurnBlock,
  type TurnDelivery,
  type TurnOutcome,
  type TurnWaitInput,
  type TurnWaitOutput,
  type TurnWaitResult,
  type TurnWaitTarget,
  type WorkspaceTurn,
} from './protocol.js';

const MAX_CONCURRENT_WAITS = 64;
type Connection = 'missing' | 'offline' | 'legacy' | 'online';
type Recovery = (result: TurnWaitResult, signal: AbortSignal) => Promise<void>;
type Recheck = (workspaceId: string) => void;

export class TurnWaits {
  private readonly listeners = new Set<Recheck>();
  private readonly observers = new Set<Recheck>();
  private readonly shutdown = new AbortController();
  private readonly blockers = new Map<string, TurnBlock[]>();
  private readonly trackRequest;
  private readonly attachReceipt;
  private readonly readReceipt;
  private readonly insertOutcome;
  private readonly readOutcome;
  private readonly confirmCandidate;
  private readonly readTurnRequests;

  constructor(
    db: DatabaseSync,
    private connection: (workspaceId: string) => Connection,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_wait_requests (
      workspace_id TEXT NOT NULL REFERENCES monitor_workspaces(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, session_id TEXT, turn_id TEXT, candidate_turn_id TEXT, delivery_state TEXT,
      PRIMARY KEY (workspace_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS turn_wait_candidates ON turn_wait_requests(workspace_id, session_id, candidate_turn_id)
      WHERE turn_id IS NULL AND candidate_turn_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS turn_wait_by_turn ON turn_wait_requests(workspace_id, session_id, turn_id)
      WHERE turn_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS turn_wait_delivered_sessions ON turn_wait_requests(workspace_id, session_id)
      WHERE delivery_state='succeeded';
    CREATE TABLE IF NOT EXISTS turn_wait_outcomes (
      workspace_id TEXT NOT NULL REFERENCES monitor_workspaces(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, turn_id TEXT NOT NULL, status TEXT NOT NULL, finished_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, session_id, turn_id)
    );`);
    this.trackRequest = db.prepare(`INSERT OR IGNORE INTO turn_wait_requests
      (workspace_id, request_id, session_id) SELECT ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM monitor_workspaces WHERE id=?)`);
    this.readReceipt = db.prepare(`SELECT session_id AS sessionId, turn_id AS turnId,
      candidate_turn_id AS candidateTurnId, delivery_state AS deliveryState
      FROM turn_wait_requests WHERE workspace_id=? AND request_id=?`);
    this.attachReceipt = db.prepare(`UPDATE turn_wait_requests SET
      session_id=coalesce(session_id, ?), turn_id=coalesce(turn_id, ?),
      candidate_turn_id=coalesce(candidate_turn_id, ?), delivery_state=?
      WHERE workspace_id=? AND request_id=?
        AND (session_id IS NULL OR ? IS NULL OR session_id=?)
        AND (turn_id IS NULL OR ? IS NULL OR turn_id=?)
        AND (candidate_turn_id IS NULL OR ? IS NULL OR candidate_turn_id=?)
        AND (delivery_state IS NULL OR delivery_state IN ('queued','pending')
          OR (delivery_state='unknown' AND ? IN ('succeeded','failed','cancelled'))
          OR (delivery_state=?
            AND ((session_id IS NULL AND ? IS NOT NULL) OR (turn_id IS NULL AND ? IS NOT NULL)
              OR (candidate_turn_id IS NULL AND ? IS NOT NULL))))`);
    this.insertOutcome = db.prepare(`INSERT OR IGNORE INTO turn_wait_outcomes
      SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM monitor_workspaces WHERE id=?)`);
    this.readOutcome = db.prepare(`SELECT status, finished_at AS finishedAt FROM turn_wait_outcomes
      WHERE workspace_id=? AND session_id=? AND turn_id=?`);
    this.confirmCandidate = db.prepare(`UPDATE turn_wait_requests SET turn_id=candidate_turn_id
      WHERE workspace_id=? AND session_id=? AND candidate_turn_id=? AND turn_id IS NULL`);
    this.readTurnRequests = db.prepare(`SELECT request_id AS requestId FROM turn_wait_requests
      WHERE workspace_id=? AND session_id=? AND turn_id=?`);
  }

  begin({ workspaceId, requestId }: TurnWaitTarget, sessionId?: string) {
    this.trackRequest.run(workspaceId, requestId, sessionId ?? null, workspaceId);
  }

  tracks({ workspaceId, requestId }: TurnWaitTarget) {
    return !!this.readReceipt.get(workspaceId, requestId);
  }

  outcome({ workspaceId, sessionId, turnId }: WorkspaceTurn) {
    return this.readOutcome.get(workspaceId, sessionId, turnId) as
      Pick<TurnOutcome, 'status' | 'finishedAt'> | undefined;
  }

  requestsForTurn({ workspaceId, sessionId, turnId }: WorkspaceTurn) {
    return this.readTurnRequests.all(workspaceId, sessionId, turnId) as { requestId: string }[];
  }

  subscribe(listener: Recheck) {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  getCandidate({ workspaceId, requestId }: TurnWaitTarget) {
    return this.readReceipt.get(workspaceId, requestId)?.candidateTurnId as
      string | null | undefined;
  }

  recordDelivery(workspaceId: string, receipt: TurnDelivery): boolean {
    const { requestId, state } = receipt;
    const sessionId = receipt.sessionId ?? null;
    let turnId = state === 'succeeded' && sessionId ? (receipt.turnId ?? null) : null;
    const candidate = state === 'succeeded' && sessionId ? (receipt.turnCandidateId ?? null) : null;
    if (
      !turnId &&
      sessionId &&
      candidate &&
      this.readOutcome.get(workspaceId, sessionId, candidate)
    )
      turnId = candidate;
    return !!this.attachReceipt.run(
      sessionId,
      turnId,
      candidate,
      state,
      workspaceId,
      requestId,
      sessionId,
      sessionId,
      turnId,
      turnId,
      candidate,
      candidate,
      state,
      state,
      sessionId,
      turnId,
      candidate,
    ).changes;
  }

  recordOutcome(workspaceId: string, outcome: TurnOutcome): boolean {
    const { sessionId, turnId, status, finishedAt } = outcome;
    const inserted = this.insertOutcome.run(
      workspaceId,
      sessionId,
      turnId,
      status,
      finishedAt,
      workspaceId,
    ).changes;
    if (inserted) this.confirmCandidate.run(workspaceId, sessionId, turnId);
    return !!inserted;
  }

  recordBlockers(workspaceId: string, blocks: TurnBlock[]) {
    for (const { sessionId, turnId } of blocks)
      this.confirmCandidate.run(workspaceId, sessionId, turnId);
  }

  // Publish only after the caller commits the persisted observations.
  publish(workspaceId: string, blocks?: TurnBlock[], factsChanged = true) {
    if (blocks) {
      factsChanged ||=
        JSON.stringify(this.blockers.get(workspaceId) ?? []) !== JSON.stringify(blocks);
      if (blocks.length) this.blockers.set(workspaceId, blocks);
      else this.blockers.delete(workspaceId);
    }
    if (!factsChanged) return;
    for (const observe of this.observers) observe(workspaceId);
    for (const listener of this.listeners) listener(workspaceId);
  }

  disconnected(workspaceId: string) {
    this.publish(workspaceId, []);
  }

  snapshot(target: TurnWaitTarget): TurnWaitResult {
    const { workspaceId, requestId } = target;
    const receipt = this.readReceipt.get(workspaceId, requestId) as
      | {
          sessionId: string | null;
          turnId: string | null;
          candidateTurnId: string | null;
          deliveryState: TurnDelivery['state'] | null;
        }
      | undefined;
    const sessionId = receipt?.sessionId ?? undefined;
    const turnId = receipt?.turnId ?? undefined;
    const candidate = turnId ?? receipt?.candidateTurnId;
    const deliveryState = receipt?.deliveryState ?? undefined;
    const current = { ...target, sessionId, turnId, deliveryState };
    if (deliveryState === 'failed') return { ...current, status: 'delivery_failed' };
    if (deliveryState === 'cancelled') return { ...current, status: 'cancelled' };
    if (sessionId && candidate) {
      const outcome = this.outcome({ workspaceId, sessionId, turnId: candidate });
      if (outcome) return { ...current, turnId: candidate, ...outcome };
    }
    const connection = this.connection(workspaceId);
    if (connection === 'missing') return { ...current, status: 'workspace_not_found' };
    if (connection === 'offline') return { ...current, status: 'offline' };
    if (sessionId && candidate) {
      const block = this.blockers
        .get(workspaceId)
        ?.find((block) => block.sessionId === sessionId && block.turnId === candidate);
      if (block)
        return {
          ...current,
          turnId: candidate,
          status: 'blocked',
          blocker: { id: block.id, kind: block.kind },
        };
      if (turnId) return { ...current, status: 'running' };
    }
    const pending =
      receipt &&
      (candidate || !deliveryState || deliveryState === 'pending' || deliveryState === 'queued');
    return {
      ...current,
      status: pending && connection === 'online' ? 'pending_delivery' : 'delivery_unconfirmed',
    };
  }

  wait(
    input: TurnWaitInput,
    signal: AbortSignal,
    recover?: Recovery,
  ): Promise<TurnWaitOutput> | undefined {
    const lifetime = new AbortController();
    const stopped = AbortSignal.any([signal, this.shutdown.signal]);
    stopped.throwIfAborted();
    if (this.listeners.size >= MAX_CONCURRENT_WAITS) return;
    const { requests, mode = 'all', timeoutMs = TURN_WAIT_TIMEOUT_MS } = input;
    const workspaces = new Set(requests.map(({ workspaceId }) => workspaceId));
    const recovering = new Set<TurnWaitTarget>();
    return new Promise((resolve, reject) => {
      let finished = false;
      const cleanup = () => {
        finished = true;
        this.listeners.delete(changed);
        clearTimeout(timer);
        stopped.removeEventListener('abort', abort);
        lifetime.abort();
      };
      const abort = () => {
        cleanup();
        reject(stopped.reason);
      };
      const check = (timeout = false) => {
        if (finished) return;
        try {
          const results = requests.map((request) => this.snapshot(request));
          const ready = ({ status }: TurnWaitResult, index: number) =>
            status !== 'running' &&
            status !== 'pending_delivery' &&
            (status !== 'delivery_unconfirmed' || !recovering.has(requests[index]!));
          const met =
            results.some(({ status }) => status === 'blocked') ||
            (mode === 'all' ? results.every(ready) : results.some(ready));
          if (met || timeout) {
            cleanup();
            resolve({
              reason: met ? 'condition_met' : 'timed_out',
              results: results.map((result) =>
                timeout &&
                result.status === 'pending_delivery' &&
                result.deliveryState === 'succeeded'
                  ? { ...result, status: 'delivery_unconfirmed' }
                  : result,
              ),
            });
          }
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      const changed = (workspaceId: string) => {
        if (workspaces.has(workspaceId)) check();
      };
      const timer = setTimeout(() => check(true), timeoutMs);
      stopped.addEventListener('abort', abort, { once: true });
      this.listeners.add(changed);
      // Register first, then read SQLite. Recovery and report delivery can race in either order.
      let initial: TurnWaitResult[];
      try {
        initial = requests.map((request) => this.snapshot(request));
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      const canRecover = (status: TurnWaitResult['status']) =>
        status === 'running' || status === 'pending_delivery' || status === 'delivery_unconfirmed';
      if (recover)
        initial.forEach(({ status }, index) => {
          if (canRecover(status)) recovering.add(requests[index]!);
        });
      check();
      if (recover && !finished)
        initial.forEach((result, index) => {
          const request = requests[index]!;
          if (!recovering.has(request)) return;
          void Promise.resolve()
            .then(() => {
              if (!lifetime.signal.aborted) return recover(result, lifetime.signal);
            })
            .then(
              () => {
                recovering.delete(request);
                check();
              },
              (error: unknown) => {
                if (finished) return;
                cleanup();
                reject(error);
              },
            );
        });
    });
  }

  close() {
    this.shutdown.abort();
    this.observers.clear();
    this.blockers.clear();
  }
}
