import type { McpServer, ToolAnnotations, ToolCallback } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { buildCommitAt } from '../build-info.js';
import type { installAccountApi } from '../http/account-api.js';
import {
  notificationDismissal,
  notificationSettings,
  notificationWatch,
  type installNotificationRoutes,
} from '../http/notification-routes.js';
import { OperationError, type OperationActor } from '../http/operation.js';
import { sub2apiSettingsInput } from '../http/sub2api-routes.js';
import type { ServerMaintenance } from '../maintenance/routes.js';
import { workspaceName, type WorkspaceGateway } from '../workspaces/gateway.js';
import type { McpCredentials } from './credentials.js';
import { workspaceId } from './protocol.js';
import { readOnly, toolError, toolResult, write } from './results.js';
import { errorFrom } from './workspace.js';

export type McpCentralServices = {
  gateway: Pick<WorkspaceGateway, 'store' | 'renameWorkspace' | 'requestClientUpdate'>;
  notifications: ReturnType<typeof installNotificationRoutes>;
  sub2api: ReturnType<typeof installAccountApi>;
  maintenance?: Pick<ServerMaintenance, 'snapshot'> & {
    requestUpdate: (actor: OperationActor) => Promise<{ ok: boolean }>;
  };
};

const empty = z.strictObject({});
const outputSchema = z.strictObject({ data: z.unknown() });
const mutation = { readOnlyHint: false, idempotentHint: false };
const deliverySettings = notificationSettings.omit({
  appRegion: true,
  appId: true,
  appSecret: true,
  replyOpenIds: true,
});

export function registerCentralTools(
  server: McpServer,
  services: McpCentralServices,
  credentials: Pick<McpCredentials, 'identity'>,
  credentialId: string,
  signal: AbortSignal,
) {
  const { gateway, notifications, sub2api, maintenance } = services;
  const authorize = () => !signal.aborted && credentials.identity(credentialId);
  const revoked = () => toolError('TOKEN_REVOKED', 'MCP token 已换发或撤销。');

  function register<S extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: S,
    annotations: ToolAnnotations,
    run: (input: z.output<S>, actor: OperationActor) => unknown,
  ) {
    const callback = async (input: z.output<S>) => {
      signal.throwIfAborted();
      const identity = authorize();
      if (!identity) return revoked();
      if (identity.user.role !== 'admin') return toolError('FORBIDDEN', '此操作需要管理员权限');
      try {
        const data = await run(input, { identity, ip: 'MCP' });
        if (!authorize()) return revoked();
        return toolResult({ data: data ?? null });
      } catch (error) {
        if (!authorize()) return revoked();
        if (!(error instanceof OperationError)) throw error;
        const failure = errorFrom({ status: error.status, body: { error: error.message } });
        return toolError(failure.code, failure.message);
      }
    };
    server.registerTool(
      'codex_monitor_' + name,
      { description, inputSchema, annotations, outputSchema },
      callback as ToolCallback<S>,
    );
  }

  register(
    'get_server_settings',
    'Read the Server build and online update capability and status.',
    empty,
    readOnly,
    () => ({
      serverBuildCommitAt: buildCommitAt,
      ...maintenance?.snapshot(),
    }),
  );
  register(
    'rename_workspace',
    'Rename an existing workspace registration.',
    z.strictObject({ workspaceId, name: workspaceName }),
    write,
    ({ workspaceId, name }) => gateway.renameWorkspace(workspaceId, name),
  );
  register(
    'update_workspace_client',
    'Request an online update of a supported, independently deployed Client. Poll get_workspaces_status.',
    z.strictObject({ workspaceId }),
    mutation,
    ({ workspaceId }, actor) => gateway.requestClientUpdate(workspaceId, actor),
  );
  register(
    'update_server',
    'Request an online Server update when the running deployment supports it. Poll get_server_settings.',
    empty,
    mutation,
    (_, actor) => {
      if (!maintenance) throw new OperationError('此部署暂不支持服务端在线更新。', 409);
      return maintenance.requestUpdate(actor);
    },
  );

  register(
    'get_notifications',
    'Read public Lark notification settings and recent delivery results.',
    empty,
    readOnly,
    notifications.state,
  );
  register(
    'list_completion_notifications',
    'Read the current generation and snapshot of shared completion notifications.',
    empty,
    readOnly,
    notifications.snapshot,
  );
  register(
    'dismiss_completion_notifications',
    'Dismiss Observed IDs from one completion snapshot. Set markRead for a single notification.',
    notificationDismissal,
    write,
    notifications.dismiss,
  );
  register(
    'list_notification_watches',
    'List sessions watched for delivery notifications.',
    empty,
    readOnly,
    notifications.watches,
  );
  register(
    'set_notification_watch',
    'Watch or unwatch a session for delivery notifications.',
    notificationWatch,
    write,
    (input) => {
      if (!gateway.store.get(input.workspaceId)) throw new OperationError('找不到工作空间', 404);
      return notifications.setWatch(input);
    },
  );
  register(
    'set_notification_settings',
    'Set the delivery policy, public URL and project aliases for the Lark integration configured by an administrator.',
    deliverySettings,
    mutation,
    (input, actor) => notifications.configure(input, actor, () => !!authorize()),
  );
  register(
    'test_notification',
    'Send a test using the currently configured Lark app and recipients.',
    empty,
    mutation,
    (_, actor) => notifications.test(actor),
  );

  register(
    'get_sub2api_settings',
    'Read the configured Sub2API base URL and connection status.',
    empty,
    readOnly,
    sub2api.getSettings,
  );
  register(
    'set_sub2api_settings',
    'Set the Sub2API site and administrator key. An existing key can be reused for the same site.',
    sub2apiSettingsInput,
    write,
    sub2api.setSettings,
  );
  register(
    'clear_sub2api_settings',
    'Remove the stored Sub2API connection.',
    empty,
    write,
    (_, actor) => sub2api.clearSettings(actor),
  );

  const queries = sub2api.queries;
  register(
    'list_sub2api_accounts',
    'Read a page of Sub2API accounts.',
    queries.accounts.schema,
    readOnly,
    (input) => queries.accounts.run(input, signal),
  );
  register(
    'get_sub2api_account_credits',
    'Read the balance for a Sub2API account.',
    queries.credits.schema,
    readOnly,
    (input) => queries.credits.run(input, signal),
  );
  register(
    'get_sub2api_account_details',
    'Read a Sub2API account and its recent usage details.',
    queries.accountDetails.schema,
    readOnly,
    (input) => queries.accountDetails.run(input, signal),
  );
  register(
    'list_sub2api_keys',
    'Read a page of Sub2API key usage for a date range.',
    queries.keys.schema,
    readOnly,
    (input) => queries.keys.run(input, signal),
  );
  register(
    'list_sub2api_calls',
    'Read a page of Sub2API call records for a date range.',
    queries.calls.schema,
    readOnly,
    (input) => queries.calls.run(input, signal),
  );
}
