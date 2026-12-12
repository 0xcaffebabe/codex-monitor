import express from 'express';
import path from 'node:path';
import { AuthStore } from './auth.js';
import type { Config } from './config.js';
import { installAccountApi } from './http/account-api.js';
import { installFrontend } from './http/frontend.js';
import { installMainNodeRoutes } from './http/main-node-routes.js';
import { installMainNodeMergeRoutes } from './http/main-node-merge-routes.js';
import { MainNodeStore, selectMainNodeProject } from './main-node.js';
import { MainNodeMerges } from './main-node-merge.js';
import { MainNodeHandoffs } from './main-node-merge-delivery.js';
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
import { dispatchOwner } from './turn-waits/dispatch-ownership.js';

/** Server owns authentication, registration and notification delivery; Codex readers live in clients. */
export function createMonitorServer(
  config: Config,
  services: { publicDir?: string; larkTransport?: LarkTransport; larkReplyListener?: LarkReplyListener; maintenance?: ServerMaintenance } = {},
) {
  const app = express(),
    auth = new AuthStore(config.dataDir, config.sessionDays);
  const sub2Api = installAccountApi(app, auth, config);
  const notifications = new NotificationService(auth.db, config.pollMs, services.larkTransport, services.larkReplyListener);
  const gateway = new WorkspaceGateway(auth, notifications);
  const turnWaits = new TurnWaits(auth.db, (workspaceId) => gateway.turnWaitConnection(workspaceId));
  notifications.turnWaits = turnWaits;
  gateway.onWorkspaceDisconnected = (workspaceId) => turnWaits.disconnected(workspaceId);
  const mainNode = new MainNodeStore(auth.db, () => gateway.list(false));
  const merges = new MainNodeMerges(auth.db);
  const mcpCredentials = new McpCredentials(auth.db);
  const managedWaits = new ManagedTurnWaits(auth.db, turnWaits, {
    target: () => mainNode.target(),
    manager: (target, sessionId) => merges.ownership(target).managerOf(sessionId),
    ownsTarget: (target, origin, result) => {
      if (!result.sessionId || !result.turnId) return true;
      const owner = dispatchOwner(auth.db, { workspaceId: result.workspaceId, sessionId: result.sessionId, turnId: result.turnId });
      if (!owner) return true;
      const ownership = merges.ownership(target);
      return owner.workspaceId === origin.workspaceId &&
        ownership.managerOf(owner.sessionId) === ownership.managerOf(origin.sessionId);
    },
    identity: (credentialId) => mcpCredentials.identity(credentialId),
    reserve: (workspaceId, requestId) => mcpCredentials.reserveRequest(workspaceId, requestId, 'main-node-resume-v1'),
    deliver: createResumeDelivery(gateway),
  }, config.pollMs);
  const mainNodeTasks = new MainNodeTasks(auth.db, turnWaits, managedWaits, (workspaceId, originId) => {
    const target = mainNode.target();
    if (target?.workspaceId !== workspaceId) return;
    const sessionId = merges.ownership(target).managerOf(originId);
    if (sessionId !== originId) return { workspaceId, projectId: target.projectId, sessionId };
  });
  const handoffs = new MainNodeHandoffs(merges, () => mainNode.target(), gateway, config.pollMs);
  notifications.completions.findManagingSession = mainNodeTasks.managementAddress.bind(mainNodeTasks);
  installMainNodeMergeRoutes(app, {
    auth, target: () => mainNode.target(), gateway, merges,
    checkResumes: (target, origins) => managedWaits.assertMergeReady(target, origins),
    wake: () => {
      handoffs.wake();
      notifications.completions.refreshManagement();
    },
  });
  installMainNodeRoutes(app, auth, gateway, mainNode, {
    dispatches: (workspaceId, ids) => mainNodeTasks.overviewDispatches(workspaceId, ids),
    waiting: (target, ids) => managedWaits.overviewWaiting(target, ids),
    ownership: (target) => merges.ownership(target),
  });
  notifications.mainNodeTasks = mainNodeTasks;
  gateway.authorizeManagedResume = (workspaceId, sessionId, requestId, userId) =>
    managedWaits.authorizeResume(workspaceId, sessionId, requestId, userId);
  gateway.stopManaged = (workspaceId, sessionId, turnId) => managedWaits.stop({ workspaceId, sessionId, turnId });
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
  installNotificationRoutes(app, auth, notifications, ({ workspaceId, sessionId }) =>
    gateway.markCompletionRead(workspaceId, sessionId),
  );
  const maintenance = services.maintenance;
  const closeMcp = installMcp(app, mcpCredentials, gateway, turnWaits, managedWaits, () => mainNode.target(), mainNodeTasks);
  notifications.readAttachment = (workspaceId, ref, signal) =>
    gateway.readNotificationAttachment(workspaceId, ref, signal);
  notifications.onConfigure = (policy, reset) => gateway.configureNotifications(policy, reset);
  maintenance?.install(app, auth);
  gateway.install(app, maintenance?.snapshot);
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
        const closeHandoffs = handoffs.close();
        turnWaits.close();
        gateway.close();
        closing = Promise.all([
          closeMcp(), notifications.close(), closeWaits, closeHandoffs, sub2Api.close(),
        ]).then(() => auth.close());
      }
      return closing;
    },
  };
}
