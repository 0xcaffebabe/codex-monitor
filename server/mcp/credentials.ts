import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { IssuedMcpToken, McpSettings } from '../../src/control-types.js';
import { appendAudit } from '../audit.js';
import { hashToken } from '../auth.js';
import type { Identity } from '../authorization.js';

// The account routes accept usernames without '#'. This operator exists only for workspace grants.
export const MCP_OPERATOR_NAME = '#MCP';

export class McpCredentials {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_credential (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      id TEXT NOT NULL, token_hash TEXT NOT NULL, issued_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_requests (
      workspace_id TEXT NOT NULL REFERENCES monitor_workspaces(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      main_node_source TEXT,
      PRIMARY KEY (workspace_id, request_id)
    )`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('mcp_requests') WHERE name='main_node_source'").get())
      db.exec('ALTER TABLE mcp_requests ADD COLUMN main_node_source TEXT');
    const current = db.prepare('SELECT id, issued_at FROM mcp_credential').get();
    if (current) this.saveDevice(String(current.id), Number(current.issued_at));
  }

  status(): McpSettings {
    const row = this.db.prepare('SELECT issued_at FROM mcp_credential').get();
    return { issuedAt: row ? Number(row.issued_at) : null };
  }

  authenticate(header: string | null): string | undefined {
    const token = /^Bearer (cm_mcp_[A-Za-z0-9_-]{43})$/i.exec(header ?? '')?.[1];
    if (!token) return;
    const row = this.db
      .prepare('SELECT id FROM mcp_credential WHERE token_hash=?')
      .get(hashToken(token));
    return row?.id as string | undefined;
  }

  identity(id: string): Identity | null {
    const row = this.db
      .prepare(
        `
      SELECT u.id AS user_id, s.expires_at FROM mcp_credential c
      JOIN sessions s ON s.id=c.id JOIN users u ON u.id=s.user_id
      WHERE c.id=? AND s.expires_at>? AND u.username=? AND u.role='admin'
    `,
      )
      .get(id, Date.now(), MCP_OPERATOR_NAME);
    return row
      ? {
          user: { id: String(row.user_id), username: MCP_OPERATOR_NAME, role: 'admin' },
          sessionId: id,
          expiresAt: Number(row.expires_at),
        }
      : null;
  }

  reserveRequest(workspaceId: string, requestId: string, fingerprint: string) {
    this.db
      .prepare('INSERT OR IGNORE INTO mcp_requests (workspace_id,request_id,fingerprint) VALUES(?,?,?)')
      .run(workspaceId, requestId, fingerprint);
    const row = this.db
      .prepare('SELECT fingerprint FROM mcp_requests WHERE workspace_id=? AND request_id=?')
      .get(workspaceId, requestId);
    return row?.fingerprint === fingerprint;
  }

  bindCreation(workspaceId: string, requestId: string, mainNodeSource: string) {
    this.db.prepare(`UPDATE mcp_requests SET main_node_source=?
      WHERE workspace_id=? AND request_id=? AND main_node_source IS NULL`)
      .run(mainNodeSource, workspaceId, requestId);
    return this.db
      .prepare('SELECT main_node_source FROM mcp_requests WHERE workspace_id=? AND request_id=?')
      .get(workspaceId, requestId)?.main_node_source === mainNodeSource;
  }

  issue(username: string, ip: string): IssuedMcpToken {
    const token = 'cm_mcp_' + randomBytes(32).toString('base64url');
    const issuedAt = Date.now();
    this.update('mcp_token_issued', username, ip, () => {
      this.clearDevice();
      const id = randomUUID();
      this.db
        .prepare('INSERT OR REPLACE INTO mcp_credential VALUES(1,?,?,?)')
        .run(id, hashToken(token), issuedAt);
      this.saveDevice(id, issuedAt);
    });
    return { token, issuedAt };
  }

  revoke(username: string, ip: string) {
    this.update('mcp_token_revoked', username, ip, () => {
      this.clearDevice();
      this.db.exec('DELETE FROM mcp_credential');
    });
  }

  private saveDevice(id: string, issuedAt: number) {
    let user = this.db.prepare('SELECT id FROM users WHERE username=?').get(MCP_OPERATOR_NAME);
    if (!user) {
      user = { id: randomUUID() };
      const lockedPassword =
        randomBytes(16).toString('hex') + ':' + randomBytes(64).toString('hex');
      this.db
        .prepare("INSERT INTO users VALUES(?,?,?,'admin',?)")
        .run(user.id, MCP_OPERATOR_NAME, lockedPassword, issuedAt);
    }
    // The hash marker has no corresponding browser bearer token. The local Client uses the device ID.
    this.db
      .prepare('INSERT OR IGNORE INTO sessions VALUES(?,?,?,?,?,?,?)')
      .run(id, 'mcp:' + id, user.id!, 'MCP', issuedAt, issuedAt, Number.MAX_SAFE_INTEGER);
  }

  private clearDevice() {
    this.db.exec(
      "DELETE FROM sessions WHERE id=(SELECT id FROM mcp_credential) AND token_hash='mcp:' || id",
    );
  }

  private update(action: string, username: string, ip: string, change: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      change();
      appendAudit(this.db, action, username, ip);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
