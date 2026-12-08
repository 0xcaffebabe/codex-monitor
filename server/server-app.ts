import express from 'express';
import path from 'node:path';
import { AuthStore } from './auth.js';
import type { Config } from './config.js';
import { installAccountApi } from './http/account-api.js';
import { installFrontend } from './http/frontend.js';
import { installMainNodeRoutes } from './http/main-node-routes.js';
import { MainNodeStore, selectMainNodeProject } from './main-node.js';
import { WorkspaceGateway } from './workspaces/gateway.js';
import { NotificationService } from './notifications/service.js';
import { MainNodeTasks } from './notifications/main-node-tasks.js';
import type { LarkTransport } from './notifications/lark.js';
import type { LarkReplyListener } from './notifications/lark-replies.js';
import { installNotificationRoutes } from './http/notification-routes.js';
import type { ServerMaintenance } from './maintenance/routes.js';
import { McpCredentials } from './mcp/credentials.js';
import { installMcp } from './mcp/http.js';
import { TurnWaits } from './turn-waits/service.js';
import { ManagedTurnWaits } from './turn-waits/managed.js';
import { createResumeDelivery } from './turn-waits/resume-delivery.js';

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
  const turnWaits = new TurnWaits(auth.db, (workspaceId) => gateway.turnWaitConnection(workspaceId));
  notifications.turnWaits = turnWaits;
  gateway.onWorkspaceDisconnected = (workspaceId) => turnWaits.disconnected(workspaceId);
  const mainNode = new MainNodeStore(auth.db, () => gateway.list(false));
  installMainNodeRoutes(app, auth, gateway, mainNode);
  const mcpCredentials = new McpCredentials(auth.db);
  const managedWaits = new ManagedTurnWaits(auth.db, turnWaits, {
    target: () => mainNode.target(),
    identity: (credentialId) => mcpCredentials.identity(credentialId),
    reserve: (workspaceId, requestId) => mcpCredentials.reserveRequest(workspaceId, requestId, 'main-node-resume-v1'),
    deliver: createResumeDelivery(gateway),
  }, config.pollMs);
  const mainNodeTasks = new MainNodeTasks(auth.db, turnWaits, managedWaits);
  notifications.mainNodeTasks = mainNodeTasks;
  gateway.authorizeManagedResume = (workspaceId, sessionId, requestId, userId) =>
    managedWaits.authorizeResume(workspaceId, sessionId, requestId, userId);
  notifications.startSession = (input, signal) => gateway.startLarkSession(input, signal);
  notifications.readMainNode = () => mainNode.settings();
  notifications.checkMainNodeProject = async (target, userId, signal) => {
    const catalog = await gateway.readLarkStartProjects(target.workspaceId, userId, signal);
    const { status, project } = selectMainNodeProject(catalog, target.projectId);
    if (status === 200) return project?.path === target.projectPath;
    if (status === 409) return false;
  };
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
  notifications.startApprovals({
    workspaces: () => gateway.list(false),
    read: gateway.readLarkApprovals.bind(gateway),
    answer: gateway.answerLarkApproval.bind(gateway),
  });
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
  }, turnWaits, managedWaits, () => mainNode.target(), mainNodeTasks);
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
        const closeWaits = managedWaits.close();
        turnWaits.close();
        gateway.close();
        closing = Promise.all([closeMcp(), notifications.close(), closeWaits]).then(() => auth.close());
      }
      return closing;
    },
  };
}
