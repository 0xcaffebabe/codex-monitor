import type { Express } from 'express';
import { z } from 'zod';
import type { Sub2ApiSettings } from '../../src/sub2api-types.js';
import { Sub2ApiClient, Sub2ApiError, sub2ApiBaseUrl, type Sub2ApiConnection } from '../sub2api.js';
import type { Sub2ApiUsageCache } from '../sub2api-usage.js';
import { admin } from './access.js';
import type { WorkspaceAuth } from '../authorization.js';
import { OperationError, sendOperation, type OperationActor } from './operation.js';

const sub2apiSettingsInput = z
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

export function installSub2ApiRoutes(
  app: Express,
  auth: Pick<WorkspaceAuth, 'log'>,
  cache: Sub2ApiUsageCache,
) {
  const publicSettings = (saved?: Sub2ApiConnection): Sub2ApiSettings => ({
    configured: !!saved,
    baseUrl: saved?.baseUrl ?? '',
  });

  const getSettings = () => publicSettings(cache.connection());
  const setSettings = (raw: unknown, actor: OperationActor) => {
    const input = sub2apiSettingsInput.safeParse(raw);
    if (!input.success) throw new OperationError('请填写有效的 Sub2API 站点地址和管理员 Key', 400);
    const baseUrl = sub2ApiBaseUrl(input.data.baseUrl);
    if (!baseUrl) throw new OperationError('请填写有效的 HTTP 或 HTTPS 站点地址', 400);
    const before = cache.connection();
    // Only retain the credential for the same normalized site address.
    const adminKey =
      input.data.adminKey ?? (before?.baseUrl === baseUrl ? before.adminKey : undefined);
    if (!adminKey) throw new OperationError('请填写此站点的管理员 Key', 400);
    cache.saveConnection({ baseUrl, adminKey });
    auth.log('sub2api_settings_saved', actor.identity.user.username, actor.ip);
    return publicSettings({ baseUrl, adminKey });
  };
  const clearSettings = (actor: OperationActor) => {
    cache.removeConnection();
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
    load: (input: z.output<S>, signal: AbortSignal) => unknown,
  ) {
    app.get(
      '/api/sub2api/' + path,
      admin,
      sendOperation(async (req, signal) => {
        const input = schema.safeParse(req.query);
        if (!input.success) throw new OperationError('Sub2API 查询参数无效', 400);
        try {
          return await load(input.data, signal);
        } catch (error) {
          if (!(error instanceof Sub2ApiError)) throw error;
          throw new OperationError(error.message, 502);
        }
      }),
    );
  }

  const needsSettings = () => new OperationError('请先配置 Sub2API', 409);
  const configured = () => {
    const saved = cache.connection();
    if (!saved) throw needsSettings();
    return saved;
  };
  const details = (id: number, platform: 'openai' | 'anthropic') => {
    configured();
    const account = cache.account(id, platform);
    if (account?.details) return account.details;
    if (account?.detailsError) throw new OperationError(account.detailsError, 502);
    return { credits: null, resetCredits: null };
  };

  app.get(
    '/api/sub2api/summary',
    admin,
    sendOperation(() => cache.summary()),
  );
  app.post(
    '/api/sub2api/refresh',
    admin,
    sendOperation(async () => {
      configured();
      await cache.refresh();
    }, 204),
  );
  query('accounts', accounts, (input) => {
    const page = cache.accounts(input);
    if (!page) throw needsSettings();
    return page;
  });
  query(
    'account-credits',
    z.object({ accountId }).strict(),
    ({ accountId }) => details(accountId, 'openai').credits,
  );
  query(
    'account-details',
    z.object({ accountId, platform: z.enum(['openai', 'anthropic']) }).strict(),
    ({ accountId, platform }) => details(accountId, platform),
  );
  query('keys', keys, (input, signal) => new Sub2ApiClient(configured(), signal).keys(input));
  query('calls', calls, (input, signal) =>
    new Sub2ApiClient(configured(), signal).callRecords(input),
  );
}
