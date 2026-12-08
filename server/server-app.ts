import express from 'express';
import path from 'node:path';
import { AuthStore } from './auth.js';
import type { Config } from './config.js';
import { installAccountApi } from './http/account-api.js';
import { installFrontend } from './http/frontend.js';
import { installMainNodeRoutes } from './http/main-node-routes.js';
import { WorkspaceGateway } from './workspaces/gateway.js';
import { NotificationService } from './notifications/service.js';
import type { LarkTransport } from './notifications/lark.js';
import type { LarkReplyListener } from './notifications/lark-replies.js';
import { installNotificationRoutes } from './http/notification-routes.js';
import type { ServerMaintenance } from './maintenance/routes.js';
import { McpCredentials } from './mcp/credentials.js';
import { installMcp } from './mcp/http.js';

/** Server owns authentication, registration and notification delivery; Codex readers live in clients. */
export function createMonitorServer(
  config: Config,
  services: { publicDir?: string; larkTransport?: LarkTransport; larkReplyListener?: LarkReplyListener; maintenance?: ServerMaintenance } = {},
) {
  const app = express(),
    auth = new AuthStore(config.dataDir, config.sessionDays);
  const sub2api = installAccountApi(app, auth, config);
  const notifications = new NotificationService(auth.db, config.pollMs, services.larkTransport, services.larkReplyListener);
  const gateway = new WorkspaceGateway(auth, notifications);
  installMainNodeRoutes(app, auth, gateway);
  const mcpCredentials = new McpCredentials(auth.db);
  notifications.startSession = (input, signal) => gateway.startLarkSession(input, signal);
  notifications.workspaceName = (id) => gateway.store.get(id)?.name;
  notifications.workspacesNamed = (name) => gateway.store.list().filter((workspace) => workspace.name === name);
  notifications.helpWorkspaces = () => gateway.larkHelpWorkspaces();
  notifications.readHelpSnapshot = (id, details, signal) => gateway.larkHelpSnapshot(id, details, signal);
  notifications.nowWorkspaces = () => gateway.larkNowWorkspaces();
  notifications.readNowSnapshot = (id, request, signal) => gateway.larkNowSnapshot(id, request, signal);
  notifications.readReplyStatus = (workspaceId, userId, requestId, signal) =>
    gateway.larkReplyStatus(workspaceId, userId, requestId, signal);
  notifications.readReplyDesktopChannel = (workspaceId, sessionId, signal) =>
    gateway.larkReplyDesktopChannel(workspaceId, sessionId, signal);
  notifications.startReplies((input, signal) => gateway.submitLarkReply(input, signal));
  const notificationActions = installNotificationRoutes(app, auth, notifications, ({ workspaceId, sessionId }) =>
    gateway.markCompletionRead(workspaceId, sessionId),
  );
  const maintenance = services.maintenance;
  const closeMcp = installMcp(app, mcpCredentials, gateway, {
    gateway, notifications: notificationActions, sub2api,
    ...(maintenance && {
      maintenance: {
        snapshot: maintenance.snapshot,
        requestUpdate: (actor) => maintenance.requestUpdate(auth, actor),
      },
    }),
  });
  notifications.readAttachment = (workspaceId, ref, signal) =>
    gateway.readNotificationAttachment(workspaceId, ref, signal);
  notifications.onConfigure = (policy, reset) => gateway.configureNotifications(policy, reset);
  services.maintenance?.install(app, auth);
  gateway.install(app, services.maintenance?.snapshot);
  installFrontend(app, path.resolve(services.publicDir || 'dist/public'));
  let closing: Promise<void> | undefined;
  return {
    app,
    auth,
    gateway,
    notifications,
    close: () => {
      if (!closing) {
        gateway.close();
        closing = Promise.all([closeMcp(), notifications.close()]).then(() => auth.close());
      }
      return closing;
    },
  };
}
