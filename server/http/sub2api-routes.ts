import type { Express } from 'express';
import { z } from 'zod';
import type { Sub2ApiSettings } from '../../src/sub2api-types.js';
import { Sub2ApiClient, Sub2ApiError, sub2ApiBaseUrl, type Sub2ApiConnection } from '../sub2api.js';
import { admin } from './access.js';
import type { WorkspaceAuth } from '../authorization.js';
import { OperationError, sendOperation, type OperationActor } from './operation.js';

export const sub2apiSettingsInput = z
  .object({
    baseUrl: z.string().trim().min(1).max(2048),
    adminKey: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{1,512}$/)
      .optional(),
  })
  .strict();
const pagination = z.object({
  page: z.coerce.number().int().positive().default(1),
  search: z.string().trim().max(100).default(''),
});
const accounts = pagination
  .extend({ type: z.enum(['oauth', 'setup-token']).default('oauth') })
  .strict();
const accountId = z.coerce.number().int().positive();
const usageDates = {
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  timezone: z.string().regex(/^[A-Za-z0-9_+/-]{1,64}$/),
};

function validUsageDates({ startDate, endDate }: { startDate: string; endDate: string }) {
  const days = (Date.parse(endDate) - Date.parse(startDate)) / 86400000;
  return days >= 0 && days < 31;
}

const filterId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .pipe(z.coerce.number<string>().int().positive())
  .optional();
const keys = pagination.extend(usageDates).strict().refine(validUsageDates);
const calls = pagination
  .pick({ page: true })
  .extend({
    ...usageDates,
    apiKey: z.string().trim().min(1).max(100).optional(),
    model: z.string().trim().min(1).max(100).optional(),
    userId: filterId,
    accountId: filterId,
    groupId: filterId,
    requestType: z.enum(['sync', 'stream', 'ws_v2', 'live', 'cyber']).optional(),
    billingMode: z.enum(['token', 'per_request', 'image', 'video']).optional(),
    billingType: z.enum(['0', '1']).optional(),
  })
  .strict()
  .refine(validUsageDates);

export function installSub2ApiRoutes(app: Express, auth: WorkspaceAuth) {
  const db = auth.db;
  db.exec(`CREATE TABLE IF NOT EXISTS sub2api_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), base_url TEXT NOT NULL, admin_key TEXT NOT NULL
  )`);
  const read = db.prepare(
    'SELECT base_url AS baseUrl, admin_key AS adminKey FROM sub2api_settings WHERE id=1',
  );
  const save = db.prepare(`INSERT INTO sub2api_settings(id,base_url,admin_key) VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url, admin_key=excluded.admin_key`);
  const remove = db.prepare('DELETE FROM sub2api_settings WHERE id=1');
  const connection = () => read.get() as Sub2ApiConnection | undefined;
  const publicSettings = (saved?: Sub2ApiConnection): Sub2ApiSettings => ({
    configured: !!saved,
    baseUrl: saved?.baseUrl ?? '',
  });

  const getSettings = () => publicSettings(connection());
  const setSettings = (raw: unknown, actor: OperationActor) => {
    const input = sub2apiSettingsInput.safeParse(raw);
    if (!input.success) throw new OperationError('请填写有效的 Sub2API 站点地址和管理员 Key', 400);
    const baseUrl = sub2ApiBaseUrl(input.data.baseUrl);
    if (!baseUrl) throw new OperationError('请填写有效的 HTTP 或 HTTPS 站点地址', 400);
    const before = connection();
    // Only retain the credential for the same normalized site address.
    const adminKey =
      input.data.adminKey ?? (before?.baseUrl === baseUrl ? before.adminKey : undefined);
    if (!adminKey) throw new OperationError('请填写此站点的管理员 Key', 400);
    save.run(baseUrl, adminKey);
    auth.log('sub2api_settings_saved', actor.identity.user.username, actor.ip);
    return publicSettings({ baseUrl, adminKey });
  };
  const clearSettings = (actor: OperationActor) => {
    remove.run();
    auth.log('sub2api_settings_removed', actor.identity.user.username, actor.ip);
    return publicSettings();
  };
  app.get('/api/sub2api/settings', admin, sendOperation(getSettings));
  app.put(
    '/api/sub2api/settings',
    admin,
    sendOperation((req) => setSettings(req.body, { identity: req.identity!, ip: req.ip ?? '' })),
  );
  app.delete(
    '/api/sub2api/settings',
    admin,
    sendOperation((req) => clearSettings({ identity: req.identity!, ip: req.ip ?? '' })),
  );

  function query<S extends z.ZodType>(
    path: string,
    schema: S,
    load: (client: Sub2ApiClient, input: z.output<S>) => Promise<unknown>,
  ) {
    async function run(input: z.output<S>, signal: AbortSignal) {
      const saved = connection();
      if (!saved) throw new OperationError('请先配置 Sub2API', 409);
      try {
        return await load(new Sub2ApiClient(saved, signal), input);
      } catch (error) {
        if (!(error instanceof Sub2ApiError)) throw error;
        throw new OperationError(error.message, 502);
      }
    }
    app.get(
      '/api/sub2api/' + path,
      admin,
      sendOperation((req, signal) => {
        const input = schema.safeParse(req.query);
        if (!input.success) throw new OperationError('Sub2API 查询参数无效', 400);
        return run(input.data, signal);
      }),
    );
    return { schema, run };
  }

  const queries = {
    accounts: query('accounts', accounts, (client, input) => client.accounts(input)),
    credits: query('account-credits', z.object({ accountId }).strict(), (client, input) =>
      client.accountCredits(input.accountId),
    ),
    accountDetails: query(
      'account-details',
      z.object({ accountId, platform: z.enum(['openai', 'anthropic']) }).strict(),
      (client, input) => client.accountDetails(input.accountId, input.platform),
    ),
    keys: query('keys', keys, (client, input) => client.keys(input)),
    calls: query('calls', calls, (client, input) => client.callRecords(input)),
  };
  return { getSettings, setSettings, clearSettings, queries };
}
