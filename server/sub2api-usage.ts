import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { legacySub2ApiEndpointId, sub2ApiWindowLabels } from '../src/sub2api-types.js';
import type {
  Sub2ApiAccountPage,
  Sub2ApiAccountType,
  Sub2ApiEndpoint,
  Sub2ApiSettings,
  Sub2ApiSnapshotStatus,
  Sub2ApiSubscriptionAccount,
  Sub2ApiSummary,
  Sub2ApiWindowUsage,
} from '../src/sub2api-types.js';
import { Sub2ApiClient, Sub2ApiError, type Sub2ApiConnection } from './sub2api.js';

const accountTypes = ['oauth', 'setup-token'] as const;
const pageSize = 10;
const defaultIntervalMs = 5 * 60_000;
const resetTimestamp = z.iso.datetime({ offset: true });

function emptyWindows(): Sub2ApiWindowUsage {
  return { fiveHour: null, sevenDay: null, resetAtMs: { fiveHour: null, sevenDay: null } };
}

function resetAtMs(value: string | null | undefined) {
  const parsed = resetTimestamp.safeParse(value);
  const timestamp = parsed.success ? Date.parse(parsed.data) : NaN;
  return timestamp > 0 ? timestamp : null;
}

type ConfiguredConnection = Sub2ApiConnection & Sub2ApiEndpoint;
type Collection = {
  version: string;
  controller: AbortController;
  done: Promise<void>;
};

function readAccount(row: Record<string, SQLOutputValue>) {
  return JSON.parse(row.payload as string) as Sub2ApiSubscriptionAccount;
}

function retainAccountData(
  account: Sub2ApiSubscriptionAccount,
  previous: Sub2ApiSubscriptionAccount | undefined,
) {
  if (previous?.platform !== account.platform) return account;
  if (account.quotaUnavailable && previous.quotas.length) {
    account.quotas = previous.quotas;
    account.updatedAt = previous.updatedAt;
  }
  if (account.detailsError) account.details = previous.details;
  return account;
}

/** Each endpoint owns an independent collector and persisted snapshot. */
export class Sub2ApiUsageCache {
  private timer?: NodeJS.Timeout;
  private active = new Map<string, Collection>();
  private closed = false;

  constructor(private db: DatabaseSync) {
    this.transaction(() => {
      const tables = new Set(
        db
          .prepare('SELECT name FROM sqlite_schema WHERE type=?')
          .all('table')
          .map(({ name }) => name),
      );
      const legacy = tables.has('sub2api_settings');
      const hasSnapshot = legacy && tables.has('sub2api_usage_snapshot');
      const hasAccounts = legacy && tables.has('sub2api_usage_accounts');
      if (hasSnapshot)
        db.exec('ALTER TABLE sub2api_usage_snapshot RENAME TO sub2api_legacy_snapshot');
      if (hasAccounts)
        db.exec('ALTER TABLE sub2api_usage_accounts RENAME TO sub2api_legacy_accounts');
      db.exec(`
        CREATE TABLE IF NOT EXISTS sub2api_endpoints (
          id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
          base_url TEXT NOT NULL, admin_key TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sub2api_usage_snapshot (
          endpoint_id TEXT PRIMARY KEY REFERENCES sub2api_endpoints(id) ON DELETE CASCADE,
          version TEXT NOT NULL, collected_at TEXT, collection_error TEXT
        );
        CREATE TABLE IF NOT EXISTS sub2api_usage_accounts (
          endpoint_id TEXT NOT NULL REFERENCES sub2api_usage_snapshot(endpoint_id) ON DELETE CASCADE,
          account_type TEXT NOT NULL,
          account_id INTEGER NOT NULL,
          position INTEGER NOT NULL,
          search_name TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (endpoint_id, account_type, account_id)
        );
      `);
      if (!legacy) return;
      db.prepare(
        `
        INSERT INTO sub2api_endpoints (id, name, base_url, admin_key)
        SELECT ?, '默认端点', base_url, admin_key FROM sub2api_settings WHERE id=1
      `,
      ).run(legacySub2ApiEndpointId);
      db.prepare(
        `
        INSERT INTO sub2api_usage_snapshot (endpoint_id, version, collected_at, collection_error)
        SELECT sub2api_endpoints.id, ?, ${hasSnapshot ? 'collected_at, collection_error' : 'NULL, NULL'}
        FROM sub2api_endpoints
        ${hasSnapshot ? 'LEFT JOIN sub2api_legacy_snapshot ON sub2api_legacy_snapshot.id=1' : ''}
        WHERE sub2api_endpoints.id=?
      `,
      ).run(randomUUID(), legacySub2ApiEndpointId);
      if (hasAccounts) {
        db.prepare(
          `
          INSERT INTO sub2api_usage_accounts
          SELECT ?, account_type, account_id, position, search_name, payload FROM sub2api_legacy_accounts
        `,
        ).run(legacySub2ApiEndpointId);
        db.exec('DROP TABLE sub2api_legacy_accounts');
      }
      if (hasSnapshot) db.exec('DROP TABLE sub2api_legacy_snapshot');
      db.exec('DROP TABLE sub2api_settings');
    });
    for (const { id } of this.settings().endpoints) this.schedule(id);
  }

  settings(): Sub2ApiSettings {
    const endpoints = this.db
      .prepare(
        `
      SELECT id, name, base_url AS baseUrl, version
      FROM sub2api_endpoints JOIN sub2api_usage_snapshot ON endpoint_id=id
      ORDER BY sub2api_endpoints.rowid
    `,
      )
      .all() as Sub2ApiEndpoint[];
    return { endpoints };
  }

  connection(id: string) {
    return this.db
      .prepare(
        `
      SELECT id, name, base_url AS baseUrl, admin_key AS adminKey, version
      FROM sub2api_endpoints JOIN sub2api_usage_snapshot ON endpoint_id=id WHERE id=?
    `,
      )
      .get(id) as ConfiguredConnection | undefined;
  }

  saveConnection(saved: Sub2ApiConnection & Pick<Sub2ApiEndpoint, 'id' | 'name'>) {
    const { id, name, baseUrl, adminKey } = saved;
    const previous = this.connection(id);
    const changed = baseUrl !== previous?.baseUrl || adminKey !== previous?.adminKey;
    this.transaction(() => {
      this.db
        .prepare(
          `
        INSERT INTO sub2api_endpoints(id, name, base_url, admin_key) VALUES(?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, base_url=excluded.base_url,
        admin_key=excluded.admin_key
      `,
        )
        .run(id, name, baseUrl, adminKey);
      if (!changed) return;
      this.db.prepare('DELETE FROM sub2api_usage_snapshot WHERE endpoint_id=?').run(id);
      this.db
        .prepare('INSERT INTO sub2api_usage_snapshot(endpoint_id, version) VALUES(?, ?)')
        .run(id, randomUUID());
    });
    this.schedule(id);
  }

  removeConnection(id: string) {
    this.db.prepare('DELETE FROM sub2api_endpoints WHERE id=?').run(id);
    this.active.get(id)?.controller.abort();
    if (!this.settings().endpoints.length) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  accounts(
    endpointId: string,
    {
      type,
      search,
      page,
    }: {
      type: Sub2ApiAccountType;
      search: string;
      page: number;
    },
  ): Sub2ApiAccountPage | undefined {
    const snapshot = this.db
      .prepare(
        `
      SELECT collected_at AS collectedAt, collection_error AS collectionError
      FROM sub2api_usage_snapshot WHERE endpoint_id=?
    `,
      )
      .get(endpointId) as Sub2ApiSnapshotStatus | undefined;
    if (!snapshot) return;
    const match =
      'FROM sub2api_usage_accounts WHERE endpoint_id=? AND account_type=? AND instr(search_name, ?) > 0';
    const args = [endpointId, type, search.toLowerCase()] as const;
    const { total } = this.db.prepare(`SELECT count(*) AS total ${match}`).get(...args)!;
    const offset = (page - 1) * pageSize;
    const items =
      offset >= Number(total)
        ? []
        : this.db
            .prepare(
              `
      SELECT payload ${match} ORDER BY position LIMIT ? OFFSET ?
    `,
            )
            .all(...args, pageSize, offset)
            .map(readAccount);
    return { ...snapshot, items, total: Number(total), pageSize };
  }

  account(endpointId: string, id: number, platform: string) {
    const accounts = this.db
      .prepare(
        `
      SELECT payload FROM sub2api_usage_accounts WHERE endpoint_id=? AND account_id=? ORDER BY account_type
    `,
      )
      .all(endpointId, id)
      .map(readAccount);
    return accounts.find(
      (account) => account.platform === platform && (account.details || account.detailsError),
    );
  }

  summary(): Sub2ApiSummary {
    const endpoints = this.db
      .prepare(
        `
      SELECT id, name, collected_at AS collectedAt, collection_error AS collectionError
      FROM sub2api_endpoints JOIN sub2api_usage_snapshot ON endpoint_id=id
      ORDER BY sub2api_endpoints.rowid
    `,
      )
      .all() as Sub2ApiSummary['endpoints'];
    const highestEndpointIds: Sub2ApiSummary['highestEndpointIds'] = {
      fiveHour: null,
      sevenDay: null,
    };
    const highest = emptyWindows();
    const accounts: Sub2ApiSummary['accounts'] = [];
    const seen = new Set<string>();
    for (const row of this.db
      .prepare(
        `
      SELECT endpoint_id, payload FROM sub2api_usage_accounts
      JOIN sub2api_endpoints ON id=endpoint_id
      ORDER BY sub2api_endpoints.rowid, account_type, position
    `,
      )
      .iterate()) {
      const { id, name, platform, quotaUnavailable, quotas } = readAccount(row);
      const endpointId = row.endpoint_id as string;
      const accountKey = `${endpointId}:${id}`;
      if (seen.has(accountKey)) continue;
      seen.add(accountKey);
      const windows = emptyWindows();
      for (const key of ['fiveHour', 'sevenDay'] as const) {
        const quota = quotas.find(({ label }) => label === sub2ApiWindowLabels[key]);
        const usage = quota?.usedPercent ?? null;
        const reset = resetAtMs(quota?.resetsAt);
        windows[key] = usage;
        windows.resetAtMs[key] = reset;
        if (usage === null) continue;
        const best = highest[key];
        const earliest = highest.resetAtMs[key];
        if (
          best === null ||
          usage > best ||
          (usage === best && reset !== null && (earliest === null || reset < earliest))
        ) {
          highest[key] = usage;
          highestEndpointIds[key] = endpointId;
          highest.resetAtMs[key] = reset;
        }
      }
      accounts.push({ endpointId, id, name, platform, quotaUnavailable, ...windows });
    }
    return { endpoints, highest, highestEndpointIds, accounts };
  }

  private schedule(id: string) {
    if (this.closed) return;
    this.timer ??= setInterval(() => {
      for (const endpoint of this.settings().endpoints) this.refreshInBackground(endpoint.id);
    }, defaultIntervalMs).unref();
    this.refreshInBackground(id);
  }

  private refreshInBackground(id: string) {
    void this.refresh(id).catch(() => console.error('Could not record Sub2API collection status'));
  }

  async refresh(id: string): Promise<void> {
    if (this.closed) return;
    const current = this.connection(id);
    if (!current) return;
    const previous = this.active.get(id);
    if (previous?.version === current.version) return previous.done;
    previous?.controller.abort();
    const controller = new AbortController();
    const done = (async () => {
      await previous?.done.catch(() => {});
      if (!controller.signal.aborted) await this.collect(current, controller.signal);
    })().finally(() => {
      if (this.active.get(id)?.controller === controller) this.active.delete(id);
    });
    this.active.set(id, { version: current.version, controller, done });
    return done;
  }

  private async collect(connection: ConfiguredConnection, signal: AbortSignal) {
    const { id, version } = connection;
    const client = new Sub2ApiClient(connection, signal);
    try {
      const accounts = new Map<Sub2ApiAccountType, Sub2ApiSubscriptionAccount[]>();
      for (const type of accountTypes) accounts.set(type, await client.subscriptionAccounts(type));
      signal.throwIfAborted();
      this.transaction(() => {
        if (this.connection(id)?.version !== version) return;
        const previous = new Map(
          this.db
            .prepare(
              `
          SELECT account_type, account_id, payload FROM sub2api_usage_accounts WHERE endpoint_id=?
        `,
            )
            .all(id)
            .map((row) => [`${row.account_type}:${row.account_id}`, readAccount(row)]),
        );
        this.db.prepare('DELETE FROM sub2api_usage_accounts WHERE endpoint_id=?').run(id);
        const insert = this.db.prepare(`
          INSERT INTO sub2api_usage_accounts(endpoint_id, account_type, account_id, position, search_name, payload)
          VALUES(?, ?, ?, ?, ?, ?)
        `);
        for (const [type, rows] of accounts) {
          for (const [position, row] of rows.entries()) {
            const account = retainAccountData(row, previous.get(`${type}:${row.id}`));
            insert.run(
              id,
              type,
              account.id,
              position,
              account.name.toLowerCase(),
              JSON.stringify(account),
            );
          }
        }
        this.db
          .prepare(
            `
          UPDATE sub2api_usage_snapshot SET collected_at=?, collection_error=NULL WHERE endpoint_id=?
        `,
          )
          .run(new Date().toISOString(), id);
      });
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Sub2ApiError ? error.message : '无法保存 Sub2API 用量快照';
      this.db
        .prepare(
          `
        UPDATE sub2api_usage_snapshot SET collection_error=? WHERE endpoint_id=? AND version=?
      `,
        )
        .run(message, id, version);
    }
  }

  private transaction(write: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    const active = [...this.active.values()];
    for (const { controller } of active) controller.abort();
    await Promise.allSettled(active.map(({ done }) => done));
  }
}
