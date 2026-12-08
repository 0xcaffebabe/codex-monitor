import path from 'node:path';
import type { Express, RequestHandler } from 'express';
import type { DesktopControl } from '../desktop.js';
import {
  hasPortableNetworkRequirements,
  mainNodeOriginRequest,
  mainNodeOriginRoute,
  projectPathKey,
} from '../main-node-permissions.js';
import type { CodexSource } from '../source.js';
import { readTurnPermissions } from '../source/turn-permissions.js';

export function installMainNodePermissionOrigin(
  app: Express,
  admin: RequestHandler,
  source: Pick<CodexSource, 'home' | 'get' | 'refresh' | 'allowsSession'>,
  bridge: Pick<DesktopControl, 'mainNodeMcpOrigin'>,
) {
  app.post(mainNodeOriginRoute, admin, async (req, res) => {
    const parsed = mainNodeOriginRequest.safeParse(req.body);
    if (!parsed.success || !path.isAbsolute(parsed.data.projectPath))
      return res.status(400).json({ error: 'Main Node 调用来源参数无效。' });
    const input = parsed.data;
    const signal = new AbortController();
    res.once('close', () => signal.abort());
    const runtime = bridge.mainNodeMcpOrigin?.(input);
    const project = projectPathKey(input.projectPath);
    if (input.managedWaitFingerprint) {
      const verified = runtime?.bound && runtime.verified && runtime.active &&
        projectPathKey(runtime.cwd) === project && source.allowsSession(input.threadId);
      return res.json({ state: verified ? 'verified' : 'unverified' });
    }
    if (!runtime?.bound) {
      await source.refresh(true);
      const session = await source.get(input.threadId);
      const inProject = runtime
        ? projectPathKey(runtime.cwd) === project
        : session && !session.subagent && projectPathKey(session.cwd) === project;
      return res.json({ state: input.key || inProject ? 'unverified' : 'other' });
    }
    if (projectPathKey(runtime.cwd) !== project) return res.json({ state: 'other' });
    if (!runtime.file || !input.turnId || !source.allowsSession(input.threadId))
      return res.json({ state: 'unverified' });
    const [permissions, sourceRequirements] = await Promise.all([
      readTurnPermissions(
        source.home,
        runtime.file,
        input.threadId,
        input.turnId,
        input.projectPath,
        signal.signal,
      ).catch(() => 'unverified' as const),
      runtime.readNetworkRequirements?.().catch(() => undefined),
    ]);
    if (signal.signal.aborted) return;
    if (bridge.mainNodeMcpOrigin?.(input)?.file !== runtime.file)
      return res.json({ state: 'unverified' });
    if (typeof permissions === 'string') return res.json({ state: permissions });
    if (!hasPortableNetworkRequirements(sourceRequirements))
      return res.json({ state: 'unsupported' });
    return res.json({ state: 'verified', permissions });
  });
}
