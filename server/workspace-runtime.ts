import path from 'node:path';
import type { Express } from 'express';
import type { Config } from './config.js';
import { installControl } from './control.js';
import type { ControlAuthorization, WorkspaceAuth } from './authorization.js';
import type { DesktopControl } from './desktop.js';
import { createDesktopControl } from './desktop-control.js';
import { DesktopWatchdog } from './desktop-watchdog.js';
import { installSessionRoutes } from './http/session-routes.js';
import { installWorkspaceExecutionRoutes } from './http/main-node-execution-routes.js';
import { installSessionProcessRoutes } from './http/session-process-routes.js';
import { windowsSessionProcesses } from './windows-session-processes.js';
import { createMacOSSessionProcesses } from './macos-session-processes.js';
import { installUsageRoutes } from './http/usage-routes.js';
import { installRealtime } from './realtime.js';
import { CodexSource } from './source.js';
import { UploadStore, installUploads } from './uploads.js';
import { UsageStore } from './usage.js';
import { ImagePreviews } from './image-previews.js';
import { ProjectTerminals } from './terminal.js';
import { installTerminalRoutes } from './http/terminal-routes.js';
import { SessionScope } from './session-scope.js';
import { ProjectGit } from './git.js';
import { installGitRoutes } from './http/git-routes.js';
import { SessionFilePreviews } from './file-preview.js';
import { installFilePreviewRoutes } from './http/file-preview-routes.js';
import { NotificationAttachments } from './notifications/attachments.js';
import { readHelpSnapshot } from './notifications/help-snapshot.js';
import { readNowSnapshot } from './notifications/now-snapshot.js';
import type { LarkNowRead } from '../src/types.js';
import { installTurnResultRoute } from './turn-waits/workspace.js';

export type WorkspaceServices = {
  control?: DesktopControl;
  authorization?: ControlAuthorization;
  workspaceId?: string;
};

/** Local capabilities shared by the legacy test harness and the WebSocket client. */
export function installWorkspaceRuntime(
  app: Express,
  config: Config,
  auth: WorkspaceAuth,
  services: WorkspaceServices = {},
) {
  const scope = new SessionScope(config.dataDir, config.sessionScope);
  const source = new CodexSource(config.codexHome, scope);
  const usage = new UsageStore(
    source,
    config.dataDir,
    config.pricingFile ?? path.resolve('config/model-pricing.json'),
  );
  const uploads = new UploadStore(auth.db, config.dataDir);
  const previews = new ImagePreviews();
  const files = new SessionFilePreviews(source, config);
  const notificationAttachments = new NotificationAttachments(source, files, config);
  installFilePreviewRoutes(app, files, previews);
  installUploads(app, uploads, previews);
  const terminals = new ProjectTerminals(auth, source, services.authorization);
  installTerminalRoutes(app, terminals);
  const realtime = installRealtime(app, auth, source, config.pollMs);
  const desktop =
    services.control ??
    createDesktopControl({
      codexHome: config.codexHome,
      activity: (id) => source.activity(id),
      onCreated: scope.include,
      onReconnect: realtime.setReconnect,
      projectPath: config.projectPath,
      permissionDb: auth.db,
      workspaceId: services.workspaceId,
      sessionCwd: async (id) => (await source.get(id))?.cwd,
    });
  const control = installControl(app, auth.db, source, desktop, uploads, services.authorization, !!services.workspaceId);
  const git = new ProjectGit(source, control.projectPath);
  installGitRoutes(app, git, auth, services.authorization);
  const processCleanup = new AbortController();
  const processAdapter =
    windowsSessionProcesses ?? createMacOSSessionProcesses(config.desktopExecutable);
  const supportsProcessCleanup = !!processAdapter;
  installSessionProcessRoutes(
    app,
    source,
    auth,
    processCleanup.signal,
    processAdapter,
    services.authorization,
  );
  const recentCreation = auth.db.prepare(`SELECT 1 FROM control_requests WHERE state='succeeded'
    AND json_extract(result_json,'$.mode')='create' AND json_extract(result_json,'$.threadId')=?
    AND json_extract(result_json,'$.acceptedAt')>? LIMIT 1`);
  installSessionRoutes(
    app,
    source,
    (id) => !!recentCreation.get(id, Date.now() - 120000),
    previews,
    realtime.getReconnect,
    supportsProcessCleanup,
    control.projectPath,
    desktop.approvals,
  );
  installWorkspaceExecutionRoutes(app, source, control.readSessionInteraction);
  installTurnResultRoute(app, source);
  installUsageRoutes(app, usage);
  const desktopWatchdog = config.desktopAutoStart
    ? new DesktopWatchdog({
        intervalMs: config.desktopCheckMs ?? 15000,
        executable: config.desktopExecutable,
      })
    : undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    processCleanup.abort();
    control.close();
    realtime.close();
    terminals.close();
    git.close();
    uploads.close();
    previews.close();
    source.close();
    closing = Promise.all([usage.close(), desktopWatchdog?.close()]).then(() => {});
    return closing;
  };
  return {
    source,
    usage,
    terminals,
    notificationAttachments,
    getReconnect: realtime.getReconnect,
    publishSessionUpdates: realtime.publishSessionUpdates,
    pendingTurnApprovals: () => desktop.approvals?.list() ?? [],
    supportsProcessCleanup,
    larkHelpSnapshot: (details: boolean) => readHelpSnapshot(source, desktop.approvals, details),
    larkNowSnapshot: (request: LarkNowRead) => readNowSnapshot(source, request),
    sendLarkReply: control.sendLarkReply,
    larkReplyStatus: control.larkReplyStatus,
    larkReplyDesktopChannel: control.larkReplyDesktopChannel,
    startLarkSession: control.startLarkSession,
    markSessionRead: async (sessionId: string) => {
      if (!closing) await desktop.markRead?.(sessionId);
    },
    close,
  };
}
