import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { sub2ApiWindowLabels } from '../src/sub2api-types.js';
import type {
  Sub2ApiAccountPage,
  Sub2ApiAccountType,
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

type ConfiguredConnection = Sub2ApiConnection & { generation: string };
type Collection = {
  generation: string;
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

/** One collector and persisted snapshot for the Server's current Sub2API configuration. */
export class Sub2ApiUsageCache {
  private timer?: NodeJS.Timeout;
  private active?: Collection;
  private closed = false;

  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sub2api_settings (
        id INTEGER PRIMARY KEY CHECK(id=1), base_url TEXT NOT NULL, admin_key TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sub2api_usage_snapshot (
        id INTEGER PRIMARY KEY REFERENCES sub2api_settings(id) ON DELETE CASCADE,
        generation TEXT NOT NULL,
        collected_at TEXT,
        collection_error TEXT
      );
      CREATE TABLE IF NOT EXISTS sub2api_usage_accounts (
        snapshot_id INTEGER NOT NULL DEFAULT 1 REFERENCES sub2api_usage_snapshot(id) ON DELETE CASCADE,
        account_type TEXT NOT NULL,
        account_id INTEGER NOT NULL,
        position INTEGER NOT NULL,
        search_name TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (account_type, account_id)
      );
    `);
    // Existing installations already have the settings row.
    db.prepare(
      `INSERT OR IGNORE INTO sub2api_usage_snapshot(id,generation)
      SELECT id, ? FROM sub2api_settings WHERE id=1`,
    ).run(randomUUID());
    if (this.connection()) this.schedule();
  }

  connection() {
    return this.db
      .prepare(
        `
      SELECT base_url AS baseUrl, admin_key AS adminKey, generation
      FROM sub2api_settings JOIN sub2api_usage_snapshot USING (id) WHERE id=1
    `,
      )
      .get() as ConfiguredConnection | undefined;
  }

  saveConnection(saved: Sub2ApiConnection) {
    this.transaction(() => {
      const previous = this.connection();
      if (saved.baseUrl === previous?.baseUrl && saved.adminKey === previous?.adminKey) return;
      this.db.exec('DELETE FROM sub2api_usage_snapshot WHERE id=1');
      this.db
        .prepare(
          `
        INSERT INTO sub2api_settings(id,base_url,admin_key) VALUES(1,?,?)
        ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url, admin_key=excluded.admin_key
      `,
        )
        .run(saved.baseUrl, saved.adminKey);
      this.db
        .prepare('INSERT INTO sub2api_usage_snapshot(id,generation) VALUES(1,?)')
        .run(randomUUID());
    });
    this.schedule();
  }

  removeConnection() {
    this.db.exec('DELETE FROM sub2api_settings WHERE id=1');
    clearInterval(this.timer);
    this.timer = undefined;
    this.active?.controller.abort();
  }

  private snapshot() {
    return this.db
      .prepare(
        `
      SELECT collected_at AS collectedAt, collection_error AS collectionError
      FROM sub2api_usage_snapshot WHERE id=1
    `,
      )
      .get() as Sub2ApiSnapshotStatus | undefined;
  }

  accounts({
    type,
    search,
    page,
  }: {
    type: Sub2ApiAccountType;
    search: string;
    page: number;
  }): Sub2ApiAccountPage | undefined {
    const snapshot = this.snapshot();
    if (!snapshot) return;
    const match = 'FROM sub2api_usage_accounts WHERE account_type=? AND instr(search_name, ?) > 0';
    const args = [type, search.toLowerCase()] as const;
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

  account(id: number, platform: string) {
    const accounts = this.db
      .prepare(
        `
      SELECT payload FROM sub2api_usage_accounts WHERE account_id=? ORDER BY account_type
    `,
      )
      .all(id)
      .map(readAccount);
    return accounts.find(
      (account) => account.platform === platform && (account.details || account.detailsError),
    );
  }

  summary(): Sub2ApiSummary {
    const snapshot = this.snapshot();
    const highest = emptyWindows();
    const accounts: Sub2ApiSummary['accounts'] = [];
    const seen = new Set<number>();
    for (const row of this.db
      .prepare(
        `
      SELECT payload FROM sub2api_usage_accounts ORDER BY account_type, position
    `,
      )
      .iterate()) {
      const { id, name, platform, quotaUnavailable, quotas } = readAccount(row);
      if (seen.has(id)) continue;
      seen.add(id);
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
          highest.resetAtMs[key] = reset;
        }
      }
      accounts.push({ id, name, platform, quotaUnavailable, ...windows });
    }
    return {
      configured: !!snapshot,
      collectedAt: snapshot?.collectedAt ?? null,
      collectionError: snapshot?.collectionError ?? null,
      highest,
      accounts,
    };
  }

  private schedule() {
    if (this.closed) return;
    const background = () => {
      void this.refresh().catch(() => console.error('Could not record Sub2API collection status'));
    };
    this.timer ??= setInterval(background, defaultIntervalMs).unref();
    background();
  }

  async refresh(): Promise<void> {
    if (this.closed) return;
    const current = this.connection();
    if (!current) return;
    const previous = this.active;
    if (previous?.generation === current.generation) return previous.done;
    previous?.controller.abort();
    const controller = new AbortController();
    const done = (async () => {
      // A change of settings supersedes the active request without starting overlapping batches.
      await previous?.done.catch(() => {});
      if (!controller.signal.aborted) await this.collect(current, controller.signal);
    })().finally(() => {
      if (this.active?.controller === controller) this.active = undefined;
    });
    this.active = { generation: current.generation, controller, done };
    return done;
  }

  private async collect(connection: ConfiguredConnection, signal: AbortSignal) {
    const client = new Sub2ApiClient(connection, signal);
    try {
      const accounts = new Map<Sub2ApiAccountType, Sub2ApiSubscriptionAccount[]>();
      for (const type of accountTypes) accounts.set(type, await client.subscriptionAccounts(type));
      signal.throwIfAborted();
      this.transaction(() => {
        if (this.connection()?.generation !== connection.generation) return;
        const previous = new Map(
          this.db
            .prepare(
              `
          SELECT account_type, account_id, payload FROM sub2api_usage_accounts
        `,
            )
            .all()
            .map((row) => [`${row.account_type}:${row.account_id}`, readAccount(row)]),
        );
        this.db.exec('DELETE FROM sub2api_usage_accounts');
        const insert = this.db.prepare(`
          INSERT INTO sub2api_usage_accounts(account_type, account_id, position, search_name, payload)
          VALUES(?, ?, ?, ?, ?)
        `);
        for (const [type, rows] of accounts) {
          for (const [position, row] of rows.entries()) {
            const account = retainAccountData(row, previous.get(`${type}:${row.id}`));
            insert.run(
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
          UPDATE sub2api_usage_snapshot SET collected_at=?, collection_error=NULL WHERE id=1
        `,
          )
          .run(new Date().toISOString());
      });
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Sub2ApiError ? error.message : '无法保存 Sub2API 用量快照';
      this.db
        .prepare(
          `
        UPDATE sub2api_usage_snapshot SET collection_error=? WHERE generation=?
      `,
        )
        .run(message, connection.generation);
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
    this.active?.controller.abort();
    await this.active?.done.catch(() => {});
  }
}
