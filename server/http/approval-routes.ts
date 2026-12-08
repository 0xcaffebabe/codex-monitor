import type { Express, Request, Response, NextFunction } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { ApprovalControl, ApprovalDecision } from '../../src/approval-types.js';
import { appendAudit } from '../audit.js';
import { ControlError } from '../control-error.js';
import {
  approvalDecision,
  larkApprovalAnswer,
  larkApprovalsPath,
  readApprovalSnapshot,
  type LarkApprovalResult,
} from '../notifications/approval-snapshot.js';
import type { CodexSource } from '../source.js';
import { validId } from '../source/session.js';

type Authorize = (req: Request) => Promise<void>;

export function installApprovalRoutes(
  app: Express,
  db: DatabaseSync,
  source: Pick<CodexSource, 'get'>,
  approvals: ApprovalControl | undefined,
  admin: (req: Request, res: Response, next: NextFunction) => unknown,
  authorize: Authorize,
  writable: (req: Request, id: string, check?: Authorize) => Promise<unknown>,
  authorizeLark: Authorize,
) {
  function control() {
    if (!approvals) throw new ControlError('此 client 暂不支持网页审批。', false, 409);
    return approvals;
  }
  function answer(req: Request, id: string, approvalId: string, decision: ApprovalDecision) {
    const before = control().get(id, approvalId);
    const result = control().answer(id, approvalId, decision);
    if (before.state === 'pending')
      appendAudit(db, 'approval_' + decision + ':' + before.id, req.identity!.user.username,
        req.identity?.purpose === 'lark-approval' ? 'Lark' : req.ip ?? '');
    return result;
  }
  const web = '/api/sessions/:id/approvals';
  app.get(web, admin, async (req, res) => {
    try {
      await authorize(req);
      const id = String(req.params.id);
      if (!(await source.get(id))) return res.status(404).json({ error: '找不到此会话' });
      res.json({ available: !!approvals, requests: approvals?.list(id) ?? [] });
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  });
  app.get(web + '/:approval', admin, async (req, res) => {
    try {
      await authorize(req);
      const id = String(req.params.id);
      if (!(await source.get(id))) return res.status(404).json({ error: '找不到此会话' });
      res.json(control().get(id, String(req.params.approval)));
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  });
  app.post(web + '/:approval', admin, async (req, res) => {
    const parsed = z.strictObject({ decision: approvalDecision }).safeParse(req.body);
    const approvalId = String(req.params.approval);
    if (!parsed.success || !validId(approvalId))
      return res.status(400).json({ error: '审批答复无效。' });
    try {
      const id = String(req.params.id);
      await writable(req, id);
      res.json(answer(req, id, approvalId, parsed.data.decision));
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  });

  const lark = (req: Request, res: Response, next: NextFunction) => {
    if (req.identity?.purpose !== 'lark-approval') return res.status(404).end();
    next();
  };
  app.get(larkApprovalsPath, lark, async (req, res) => {
    await authorizeLark(req);
    const snapshot = await readApprovalSnapshot(source, approvals);
    await authorizeLark(req);
    res.json(snapshot);
  });
  app.post(larkApprovalsPath + '/:id/:approval', lark, async (req, res) => {
    const parsed = larkApprovalAnswer.safeParse(req.body);
    const id = String(req.params.id);
    const approvalId = String(req.params.approval);
    if (!parsed.success || !validId(id) || !z.uuid().safeParse(approvalId).success)
      return res.status(400).end();

    const reply = (result: LarkApprovalResult) => res.json(result);
    const { turnId, revision, decision } = parsed.data;
    try {
      await writable(req, id, authorizeLark);
      const current = control().get(id, approvalId);
      if (current.turnId !== turnId) return reply({ state: 'cancelled' });
      if (current.state !== 'pending')
        return reply({ state: current.state, decision: current.decision });
      if (decision === 'accept' && (!current.canAccept || (current.revision ?? 0) !== revision))
        return reply({ state: 'changed' });
      const result = answer(req, id, approvalId, decision);
      return reply({ state: 'answered', decision: result.decision, applied: true });
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      if (error.status === 404 || error.status === 410) return reply({ state: 'cancelled' });
      if (error.status === 409) return reply({ state: 'unavailable' });
      res.status(error.status).end();
    }
  });
}
