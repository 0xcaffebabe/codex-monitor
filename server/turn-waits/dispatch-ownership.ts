import type { DatabaseSync } from 'node:sqlite';
import type { WorkspaceTurn } from './protocol.js';

/** Resolve the original Main Node dispatch independently of the parents being displayed. */
export function dispatchOwner(db: DatabaseSync, { workspaceId, sessionId, turnId }: WorkspaceTurn) {
  return db.prepare(`
    SELECT d.workspace_id AS workspaceId, d.session_id AS sessionId, d.turn_id AS turnId
    FROM turn_wait_requests r
    JOIN main_node_task_dispatches d ON d.target_workspace_id=r.workspace_id AND d.request_id=r.request_id
    WHERE r.workspace_id=? AND r.session_id=? AND r.turn_id=? AND r.delivery_state='succeeded'
    ORDER BY d.rowid LIMIT 1
  `).get(workspaceId, sessionId, turnId) as WorkspaceTurn | undefined;
}
