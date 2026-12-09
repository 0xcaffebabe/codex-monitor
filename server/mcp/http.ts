import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Express } from 'express';
import { MAX_UPLOAD_BYTES } from '../../src/attachment-types.js';
import { admin } from '../http/access.js';
import type { MainNodeStore } from '../main-node.js';
import { mainNodeOriginHeader } from '../main-node-permissions.js';
import { MAX_JSON_BODY } from '../transport/protocol.js';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import type { McpCredentials } from './credentials.js';
import { createMonitorMcpTools } from './tools.js';
import { createMcpWorkspace } from './workspace.js';
import type { TurnWaits } from '../turn-waits/service.js';
import type { ManagedTurnWaits } from '../turn-waits/managed.js';
import type { MainNodeTasks } from '../notifications/main-node-tasks.js';

const maxMcpBody = 4 * Math.ceil(MAX_UPLOAD_BYTES / 3) + MAX_JSON_BODY;

function unauthorized() {
  return Response.json(
    { error: '需要有效的 MCP token。' },
    {
      status: 401,
      headers: {
        'WWW-Authenticate': 'Bearer realm="codex-monitor-mcp"',
        'Cache-Control': 'no-store',
      },
    },
  );
}

export function installMcp(
  app: Express,
  credentials: McpCredentials,
  gateway: Parameters<typeof createMcpWorkspace>[0] & Pick<WorkspaceGateway, 'renameWorkspace'>,
  turnWaits: TurnWaits,
  managedWaits: ManagedTurnWaits,
  mainNodeTarget: MainNodeStore['target'],
  mainNodeTasks: MainNodeTasks,
) {
  app.get('/api/mcp/settings', admin, (_req, res) => res.json(credentials.status()));
  app.post('/api/mcp/settings', admin, (req, res) =>
    res.status(201).json(credentials.issue(req.identity!.user.username, req.ip ?? '')),
  );
  app.delete('/api/mcp/settings', admin, (req, res) => {
    credentials.revoke(req.identity!.user.username, req.ip ?? '');
    res.status(204).end();
  });

  const workspace = createMcpWorkspace(gateway, credentials, turnWaits, mainNodeTarget, mainNodeTasks);
  const handler = createMcpHandler(
    ({ authInfo, requestInfo }) => {
      if (!authInfo || !requestInfo) throw new Error('Missing authorized MCP request');
      return createMonitorMcpTools(
        workspace,
        gateway,
        credentials,
        authInfo.clientId,
        requestInfo.signal,
        turnWaits,
        managedWaits,
        requestInfo.headers.get(mainNodeOriginHeader),
      );
    },
    { legacy: 'stateless', maxRequestBodySize: maxMcpBody, maxSubscriptions: 0 },
  );

  const node = toNodeHandler(
    {
      async fetch(request, options) {
        const header = request.headers.get('authorization');
        const credentialId = credentials.authenticate(header);
        if (!credentialId || !credentials.identity(credentialId)) return unauthorized();
        const response = await handler.fetch(request, {
          ...options,
          authInfo: { clientId: credentialId, token: header!.slice(7), scopes: [] },
        });
        response.headers.set('Cache-Control', 'no-store');
        return response;
      },
    },
    { maxRequestBodySize: maxMcpBody },
  );
  let largeRequests = 0;
  app.all('/mcp', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Authenticate before the SDK reads a file-sized JSON body, then recheck after receipt.
    const credentialId = credentials.authenticate(req.get('authorization') ?? null);
    if (!credentialId || !credentials.identity(credentialId))
      return res
        .setHeader('WWW-Authenticate', 'Bearer realm="codex-monitor-mcp"')
        .status(401)
        .json({ error: '需要有效的 MCP token。' });
    const length = Number(req.get('content-length') ?? 0);
    if (req.get('transfer-encoding') || length > MAX_JSON_BODY) {
      if (largeRequests >= 2)
        return res.status(429).json({ error: '同时处理的 MCP 大请求过多，请稍后重试。' });
      largeRequests++;
      try {
        await node(req, res);
      } finally {
        largeRequests--;
      }
    } else {
      await node(req, res);
    }
  });
  return handler.close;
}
