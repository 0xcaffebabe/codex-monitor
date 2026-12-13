import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import { legacySub2ApiEndpointId } from '../../src/sub2api-types.js';
import { Sub2ApiClient, Sub2ApiError, sub2ApiBaseUrl } from '../sub2api.js';
import type { Sub2ApiUsageCache } from '../sub2api-usage.js';
import { admin } from './access.js';
import type { WorkspaceAuth } from '../authorization.js';
import { OperationError, sendOperation, type OperationActor } from './operation.js';

const sub2apiSettingsInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    baseUrl: z.string().trim().min(1).max(2048),
    adminKey: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{1,512}$/)
      .optional(),
  })
  .strict();
const endpointId = z.union([z.uuid(), z.literal(legacySub2ApiEndpointId)]);
const endpointSelection = z.object({ endpointId: endpointId.optional() });
const pagination = endpointSelection.extend({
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
  .pick({ page: true, endpointId: true })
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
  function existing(id: string) {
    const saved = cache.connection(id);
    if (!saved) throw new OperationError('此 Sub2API 端点已移除，请重新选择', 404);
    return saved;
  }

  function setSettings(raw: unknown, actor: OperationActor, id?: string) {
    const input = sub2apiSettingsInput.safeParse(raw);
    if (!input.success)
      throw new OperationError('请填写有效的 Sub2API 端点名称、站点地址和管理员 Key', 400);
    const { name } = input.data;
    const baseUrl = sub2ApiBaseUrl(input.data.baseUrl);
    if (!baseUrl) throw new OperationError('请填写有效的 HTTP 或 HTTPS 站点地址', 400);
    const before = id ? existing(id) : undefined;
    // A saved credential can only be reused for the same normalized address.
    const adminKey =
      input.data.adminKey ?? (before?.baseUrl === baseUrl ? before.adminKey : undefined);
    if (!adminKey) throw new OperationError('请填写此站点的管理员 Key', 400);
    if (
      cache
        .settings()
        .endpoints.some(
          (endpoint) => endpoint.id !== id && endpoint.name.toLowerCase() === name.toLowerCase(),
        )
    )
      throw new OperationError('此 Sub2API 端点名称已存在', 409);
    cache.saveConnection({ id: id ?? randomUUID(), name, baseUrl, adminKey });
    auth.log('sub2api_settings_saved', actor.identity.user.username, actor.ip);
    return cache.settings();
  }

  function settingsId(raw: unknown) {
    const parsed = endpointId.safeParse(raw);
    if (!parsed.success) throw new OperationError('Sub2API 端点无效', 400);
    return parsed.data;
  }

  app.get(
    '/api/sub2api/settings',
    admin,
    sendOperation(() => cache.settings()),
  );
  app.post(
    '/api/sub2api/settings',
    admin,
    sendOperation((req) => setSettings(req.body, { identity: req.identity!, ip: req.ip ?? '' })),
  );
  app.put(
    '/api/sub2api/settings/:endpointId',
    admin,
    sendOperation((req) =>
      setSettings(
        req.body,
        { identity: req.identity!, ip: req.ip ?? '' },
        settingsId(req.params.endpointId),
      ),
    ),
  );
  app.delete(
    '/api/sub2api/settings/:endpointId',
    admin,
    sendOperation((req) => {
      const id = settingsId(req.params.endpointId);
      existing(id);
      cache.removeConnection(id);
      auth.log('sub2api_settings_removed', req.identity!.user.username, req.ip ?? '');
      return cache.settings();
    }),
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

  function configured(id?: string) {
    if (id) return existing(id);
    const { endpoints } = cache.settings();
    if (endpoints.length === 1) return existing(endpoints[0].id);
    if (endpoints.length > 1) throw new OperationError('请选择 Sub2API 端点', 400);
    throw new OperationError('请先配置 Sub2API', 409);
  }

  const details = (
    endpointId: string | undefined,
    id: number,
    platform: 'openai' | 'anthropic',
  ) => {
    const account = cache.account(configured(endpointId).id, id, platform);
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
    sendOperation(async (req) => {
      const input = endpointSelection.strict().safeParse(req.query);
      if (!input.success) throw new OperationError('Sub2API 查询参数无效', 400);
      await cache.refresh(configured(input.data.endpointId).id);
    }, 204),
  );
  query('accounts', accounts, (input) => cache.accounts(configured(input.endpointId).id, input));
  query(
    'account-credits',
    endpointSelection.extend({ accountId }).strict(),
    ({ endpointId, accountId }) => details(endpointId, accountId, 'openai').credits,
  );
  query(
    'account-details',
    endpointSelection.extend({ accountId, platform: z.enum(['openai', 'anthropic']) }).strict(),
    ({ endpointId, accountId, platform }) => details(endpointId, accountId, platform),
  );
  query('keys', keys, (input, signal) =>
    new Sub2ApiClient(configured(input.endpointId), signal).keys(input),
  );
  query('calls', calls, (input, signal) =>
    new Sub2ApiClient(configured(input.endpointId), signal).callRecords(input),
  );
}
