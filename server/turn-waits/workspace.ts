import type { DatabaseSync } from 'node:sqlite';
import type { Express } from 'express';
import { z } from 'zod';
import { admin, fail } from '../http/access.js';
import { MCP_OPERATOR_NAME } from '../authorization.js';
import type { CodexSource } from '../source.js';
import { turnDeliverySchema, turnLocationSchema } from './protocol.js';

/** Journal entries are created in the transaction that changes the receipt. */
export class TurnReceiptOutbox {
  private readonly select;
  private readonly remove;
  constructor(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_receipt_reports (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT UNIQUE NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS turn_receipt_reports_update
      AFTER UPDATE OF state, result_json ON control_requests
      WHEN NEW.state IN ('succeeded','failed','unknown','cancelled')
        AND EXISTS (SELECT 1 FROM users WHERE id=NEW.user_id AND username='${MCP_OPERATOR_NAME}')
        AND (NEW.state IS NOT OLD.state OR NEW.result_json IS NOT OLD.result_json)
      BEGIN
        INSERT OR REPLACE INTO turn_receipt_reports (request_id) VALUES (NEW.id);
      END;`);
    this.select = db.prepare(`SELECT seq, r.id, r.state, r.result_json AS result
      FROM turn_receipt_reports q JOIN control_requests r ON r.id=q.request_id
      WHERE r.state IN ('succeeded','failed','unknown','cancelled') ORDER BY seq LIMIT ?`);
    this.remove = db.prepare('DELETE FROM turn_receipt_reports WHERE seq=?');
  }
  pending(limit: number) {
    return this.select.all(limit).flatMap(({ seq, id, state, result }) => {
      const receipt = JSON.parse(String(result)) ?? {};
      const entry = turnDeliverySchema.safeParse({
        requestId: id,
        state,
        sessionId: receipt.threadId,
        turnId: receipt.turnId,
        turnCandidateId: receipt.turnCandidateId,
      });
      if (entry.success) return [{ seq: Number(seq), receipt: entry.data }];
      // Leave the original receipt available to its authenticated reader.
      this.remove.run(seq!);
      return [];
    });
  }
  acknowledge(sequences: number[]) {
    for (const sequence of sequences) this.remove.run(sequence);
  }
}

export function installTurnResultRoute(app: Express, source: Pick<CodexSource, 'turnResult'>) {
  const includeReply = z.enum(['true', 'false']).optional();
  app.get('/api/sessions/:id/turns/:turnId', admin, async (req, res) => {
    const location = turnLocationSchema.safeParse({
      sessionId: req.params.id,
      turnId: req.params.turnId,
    });
    const include = includeReply.safeParse(req.query.reply);
    if (!location.success || !include.success) return fail(res, 400, '轮次标识无效');
    const { sessionId, turnId } = location.data;
    const result = await source.turnResult(sessionId, turnId, include.data !== 'false');
    if (!result) return res.status(202).json({ state: 'syncing' });
    // Bound the escaped UTF-8 bytes as well as the characters crossing the tunnel.
    const { reply, ...data } = result;
    if (reply === undefined) return res.json(data);
    const clipped = reply.slice(0, 12_000).replace(/[\uD800-\uDBFF]$/, '');
    let text = clipped;
    while (Buffer.byteLength(JSON.stringify(text)) > 48 * 1024)
      text = text.slice(0, Math.floor(text.length * 0.75)).replace(/[\uD800-\uDBFF]$/, '');
    return res.json({ ...data, reply: text, truncated: text !== reply });
  });
}
