import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { ApprovalDecision } from '../../src/approval-types.js';
import {
  approvalDecision,
  approvalLabel,
  type LarkApprovalAnswer,
  type LarkApprovalResult,
  type LarkApprovalSnapshot,
  type PendingLarkApproval,
} from './approval-snapshot.js';
import type { LarkApp } from './lark-app.js';
import { LarkDeliveryError } from './lark.js';
import { larkRequestId, type larkCardAction, type LarkActionResponse } from './lark-replies.js';
import type { NotificationConfig } from './store.js';

type Workspace = { id: string; name: string; online: boolean; approvalStatus?: boolean };
type Authorization = () => boolean;
export type LarkApprovalWorkspace = {
  workspaces: () => Workspace[];
  read: (workspaceId: string, userId: string, allowed: Authorization, signal: AbortSignal) => Promise<LarkApprovalSnapshot | undefined>;
  answer: (workspaceId: string, userId: string, allowed: Authorization, signal: AbortSignal,
    approval: Pick<PendingLarkApproval, 'threadId' | 'id'>, answer: LarkApprovalAnswer) =>
      Promise<{ status: number; result?: LarkApprovalResult }>;
};
type CardState = 'pending' | ApprovalDecision | 'expired' | 'cancelled';
type CardOutcome = Exclude<CardState, 'pending'>;
type Binding = {
  id: string;
  destination: string;
  adminId: string;
  workspaceId: string;
  workspaceName: string;
  openId: string;
  messageId: string | null;
  chatId: string | null;
  approvalJson: string;
  state: CardState;
  outcome: CardOutcome | null;
  attempts: number;
  nextAt: number;
};
type CardCallback = NonNullable<ReturnType<typeof larkCardAction>>;
const approvalAction = z.strictObject({
  approvalCard: z.uuid(),
  revision: z.number().int().nonnegative(),
  decision: approvalDecision,
});
const approvalFeedback: Record<CardOutcome, string> = {
  accept: '已允许本次',
  decline: '已拒绝',
  expired: '审批已过期',
  cancelled: '原审批已失效',
};
const isSameApproval = (a: PendingLarkApproval, b: Pick<PendingLarkApproval, 'id' | 'threadId' | 'turnId'>) =>
  a.id === b.id && a.threadId === b.threadId && a.turnId === b.turnId;
const plain = (content: string) => ({ tag: 'plain_text', content });
const line = (content: string) => ({ tag: 'div', text: plain(content) });

function approvalCard(config: NotificationConfig, binding: Binding, approval: PendingLarkApproval, state: CardState, target?: string) {
  const button = (label: string, decision: ApprovalDecision, type: string) => ({
    tag: 'button', type, text: plain(label),
    behaviors: [{ type: 'callback', value: { approvalCard: binding.id, revision: approval.revision, decision } }],
  });
  const elements: object[] = [line([
    '工作空间：' + binding.workspaceName,
    '会话：' + (approval.session || '未命名会话') + ' · ' + approval.threadId.slice(-8),
    ...(approval.project ? ['项目：' + approval.project] : []),
    '操作：' + approval.title,
    ...(target ? ['目标节点：' + target] : []),
    ...approval.summary,
    approval.scope,
  ].join('\n'))];
  if (config.publicUrl) {
    const url = new URL(config.publicUrl);
    url.searchParams.set('workspace', binding.workspaceId);
    url.searchParams.set('session', approval.threadId);
    elements.push({
      tag: 'button', text: plain('查看原会话'), behaviors: [{ type: 'open_url', default_url: url.href }],
    });
  }
  if (state === 'pending') {
    if (approval.canAccept) elements.push(button('允许本次', 'accept', 'primary'));
    elements.push(button('拒绝', 'decline', 'danger'));
  } else {
    elements.push(line(approvalFeedback[state]));
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: plain(state === 'pending' ? 'Codex 待审批' : 'Codex 审批 · ' + approvalFeedback[state]),
      template: state === 'pending' ? 'orange' : 'grey',
    },
    body: { elements },
  };
}

const replyToast = (type: 'error' | 'info' | 'success', content: string): LarkActionResponse => ({ toast: { type, content } });
const selectBinding = `SELECT id, destination, admin_id AS adminId, workspace_id AS workspaceId,
  workspace_name AS workspaceName, open_id AS openId, message_id AS messageId, chat_id AS chatId,
  approval_json AS approvalJson, state, outcome, attempts, next_at AS nextAt FROM notification_lark_approval_cards`;
const retentionMs = 30 * 86400000;

/** The original Client owns approval state. Server persists delivery identity and the last rendered state. */
export class LarkApprovals {
  private scanning?: Promise<void>;
  private nextScan = 0;

  constructor(
    private db: DatabaseSync,
    private app: LarkApp,
    private remote: LarkApprovalWorkspace,
    private authorized: (config: NotificationConfig, openId: string) => boolean,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS notification_lark_approval_cards (
        id TEXT PRIMARY KEY, destination TEXT NOT NULL, admin_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL, workspace_name TEXT NOT NULL, open_id TEXT NOT NULL,
        approval_id TEXT NOT NULL, approval_json TEXT NOT NULL, expires_at INTEGER NOT NULL, message_id TEXT, chat_id TEXT,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0, outcome TEXT,
        UNIQUE(destination, message_id)
      );
      CREATE INDEX IF NOT EXISTS notification_lark_approval_pending
        ON notification_lark_approval_cards(destination, admin_id, workspace_id) WHERE state='pending';
      CREATE INDEX IF NOT EXISTS notification_lark_approval_expiry ON notification_lark_approval_cards(expires_at);
    `);
  }

  poll(config: NotificationConfig, signal: AbortSignal) {
    if (this.scanning || signal.aborted || Date.now() < this.nextScan ||
        !config.replyOpenIds.some((openId) => this.authorized(config, openId))) return this.scanning;
    this.nextScan = Date.now() + 1000;
    this.scanning = this.scan(config, signal).catch(() => {
      // The next poll refreshes from the Client before attempting any delivery.
    }).finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  private async scan(config: NotificationConfig, signal: AbortSignal) {
    this.db.prepare('DELETE FROM notification_lark_approval_cards WHERE expires_at<=?').run(Date.now() - retentionMs);
    const workspaces = this.remote.workspaces();
    const registered = new Set(workspaces.map(({ id }) => id));
    const pendingWorkspaces = this.db.prepare(`SELECT DISTINCT workspace_id FROM notification_lark_approval_cards
      WHERE destination=? AND admin_id=? AND state='pending'`).all(config.larkDestination, config.replyAdminId);
    for (const { workspace_id } of pendingWorkspaces) {
      const id = String(workspace_id);
      if (!registered.has(id)) workspaces.push({ id, name: '', online: false });
    }
    for (let index = 0; index < workspaces.length && !signal.aborted; index += 4)
      await Promise.allSettled(workspaces.slice(index, index + 4).map((workspace) =>
        this.syncWorkspace(config, workspace, registered.has(workspace.id), signal),
      ));
  }

  private async syncWorkspace(config: NotificationConfig, workspace: Workspace, registered: boolean, signal: AbortSignal) {
    const allowed = () => !signal.aborted && config.replyOpenIds.some((openId) => this.authorized(config, openId));
    const snapshot = workspace.online && workspace.approvalStatus
      ? await this.remote.read(workspace.id, config.replyAdminId, allowed, signal).catch(() => undefined)
      : undefined;
    if (!allowed()) return;

    const pending = new Map(snapshot?.pending.map((approval) => [approval.id, approval]));
    const settled = new Map(snapshot?.settled.map((receipt) => [receipt.id, receipt]));
    this.register(config, workspace, pending.values());
    const rows = this.db.prepare(selectBinding + " WHERE destination=? AND admin_id=? AND workspace_id=? AND state='pending' AND next_at<=? ORDER BY next_at,rowid")
      .all(config.larkDestination, config.replyAdminId, workspace.id, Date.now()) as unknown as Binding[];
    let sendCount = 0;
    for (const binding of rows) {
      if (signal.aborted || sendCount >= 16) break;
      if (!this.authorized(config, binding.openId)) continue;
      const original = JSON.parse(binding.approvalJson) as PendingLarkApproval;
      const latest = pending.get(original.id);
      const result = settled.get(original.id);
      const current = latest && isSameApproval(original, latest) ? latest : undefined;
      let state: CardState = binding.outcome ?? 'pending';
      if (!binding.outcome) {
        if (result && isSameApproval(original, result))
          state = result.state === 'answered' ? result.decision ?? 'cancelled' : result.state;
        else if (original.expiresAt <= Date.now()) state = 'expired';
        else if (!registered || (snapshot && !current)) state = 'cancelled';
      }
      if (state === 'pending' && (!current || (binding.messageId && original.revision === current.revision))) continue;
      // An unsent card has no state to update remotely.
      if (!binding.messageId && state !== 'pending') {
        this.db.prepare('UPDATE notification_lark_approval_cards SET state=? WHERE id=?').run(state, binding.id);
        continue;
      }
      sendCount++;
      await this.deliver(config, binding, current ?? original, state, signal);
    }
  }

  private register(config: NotificationConfig, workspace: Workspace, pending: Iterable<PendingLarkApproval>) {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO notification_lark_approval_cards
      (id,destination,admin_id,workspace_id,workspace_name,open_id,approval_id,approval_json,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    for (const approval of pending) {
      if (approval.expiresAt <= Date.now()) continue;
      const scope = JSON.stringify([config.larkDestination, config.replyAdminId, workspace.id, approval.threadId, approval.turnId, approval.id]);
      const snapshot = JSON.stringify(approval);
      for (const openId of config.replyOpenIds)
        insert.run(larkRequestId(scope, openId), config.larkDestination, config.replyAdminId, workspace.id,
          approvalLabel(workspace.name, 80) || workspace.id, openId, approval.id, snapshot, approval.expiresAt);
    }
  }

  private card(config: NotificationConfig, binding: Binding, approval: PendingLarkApproval, state: CardState) {
    const target = approval.targetWorkspaceId && this.remote.workspaces().find(({ id }) => id === approval.targetWorkspaceId);
    return approvalCard(config, binding, approval, state, target ? approvalLabel(target.name, 80) : approval.targetWorkspaceId);
  }

  private async deliver(config: NotificationConfig, binding: Binding, approval: PendingLarkApproval, state: CardState, signal: AbortSignal) {
    const attempts = binding.attempts + 1;
    // Reserve the same Lark UUID before sending and keep it across retries or a Server restart.
    const retry = !binding.messageId ? [5000, 30000, Infinity][binding.attempts] : 30000;
    const nextAt = Number.isFinite(retry) ? Date.now() + retry : Date.now() + retentionMs;
    this.db.prepare('UPDATE notification_lark_approval_cards SET attempts=?,next_at=? WHERE id=?').run(attempts, nextAt, binding.id);
    const data = this.card(config, binding, approval, state);
    let { messageId, chatId } = binding;
    try {
      const sender = await this.app.sender(config, signal);
      if (signal.aborted || !this.authorized(config, binding.openId) ||
          (state === 'pending' && approval.expiresAt <= Date.now())) return;
      if (messageId) await sender.updateCard(messageId, data);
      else {
        const sent = await sender.sendCard(binding.openId, binding.id, data);
        if (!sent.messageId || !sent.chatId) return;
        ({ messageId, chatId } = sent);
      }
      this.db.prepare(`UPDATE notification_lark_approval_cards
        SET message_id=?,chat_id=?,approval_json=?,state=?,attempts=0,next_at=0 WHERE id=?`)
        .run(messageId, chatId, JSON.stringify(approval), state, binding.id);
    } catch (error) {
      if (signal.aborted || !(error instanceof LarkDeliveryError) || error.retryable) return;
      this.db.prepare('UPDATE notification_lark_approval_cards SET next_at=? WHERE id=?')
        .run(Date.now() + retentionMs, binding.id);
    }
  }

  async handle(config: NotificationConfig, callback: CardCallback, signal: AbortSignal) {
    const value = callback.action.value;
    if (typeof value !== 'object' || !value || !('approvalCard' in value)) return;
    const action = approvalAction.safeParse(value).data;
    const invalid = () => replyToast('error', '此审批卡片已失效或与当前私聊不匹配。');
    if (!action) return invalid();
    const binding = this.db.prepare(selectBinding + ' WHERE id=? AND destination=? AND message_id=? AND chat_id=? AND open_id=? AND admin_id=?')
      .get(action.approvalCard, config.larkDestination, callback.messageId, callback.chatId, callback.openId, config.replyAdminId) as Binding | undefined;
    if (!binding) return invalid();
    const allowed = () => !signal.aborted && this.authorized(config, binding.openId);
    if (!allowed()) return replyToast('error', '此账号未获授权操作此卡片。');
    const approval = JSON.parse(binding.approvalJson) as PendingLarkApproval;
    const handled = (state: CardOutcome, applied = false) =>
      replyToast(applied ? 'success' : 'info', approvalFeedback[state]);
    if (binding.outcome) return handled(binding.outcome);
    if (binding.state !== 'pending') return handled(binding.state);
    const changed = () => replyToast('info', '审批详情已更新，请等待卡片刷新或打开原会话。');
    if (action.decision === 'accept' && (!approval.canAccept || action.revision !== approval.revision))
      return changed();
    const workspace = this.remote.workspaces().find(({ id }) => id === binding.workspaceId);
    if (!workspace) return handled('cancelled');
    if (!workspace.online) return approval.expiresAt <= Date.now()
      ? handled('expired')
      : replyToast('error', '原工作空间已离线，连接恢复后请查看原会话。');

    const response = await this.remote.answer(binding.workspaceId, binding.adminId, allowed, signal, approval, {
      turnId: approval.turnId, revision: action.revision, decision: action.decision,
    }).catch(() => undefined);
    if (!allowed()) return replyToast('error', '此账号的审批授权已失效。');
    const result = response?.result;
    const record = (outcome: CardOutcome, applied = false) => {
      this.db.prepare(`UPDATE notification_lark_approval_cards SET outcome=?,next_at=0
        WHERE workspace_id=? AND approval_id=? AND destination=? AND admin_id=? AND state='pending' AND outcome IS NULL`)
        .run(outcome, binding.workspaceId, approval.id, binding.destination, binding.adminId);
      return handled(outcome, applied);
    };
    if (result?.state === 'answered' && result.decision) return record(result.decision, result.applied);
    if (result?.state === 'expired' || result?.state === 'cancelled') return record(result.state);
    if (result?.state === 'changed') return changed();
    if (result?.state === 'unavailable' || response?.status === 404) return record('cancelled');
    if (response?.status === 401 || response?.status === 403)
      return replyToast('error', '审批授权已失效或复核超时，请查看原会话。');
    return replyToast('info', '暂未确认审批结果，请查看原会话。');
  }

  close() { return this.scanning; }
}
