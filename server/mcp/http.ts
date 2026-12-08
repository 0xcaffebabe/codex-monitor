import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Express } from 'express';
import { admin } from '../http/access.js';
import { MAX_JSON_BODY } from '../transport/protocol.js';
import type { McpCredentials } from './credentials.js';
import { createMonitorMcpTools } from './tools.js';
import { createMcpWorkspace } from './workspace.js';

export function installMcp(
  app: Express,
  credentials: McpCredentials,
  gateway: Parameters<typeof createMcpWorkspace>[0],
) {
  app.get('/api/mcp/settings', admin, (_req, res) => res.json(credentials.status()));
  app.post('/api/mcp/settings', admin, (req, res) =>
    res.status(201).json(credentials.issue(req.identity!.user.username, req.ip ?? '')),
  );
  app.delete('/api/mcp/settings', admin, (req, res) => {
    credentials.revoke(req.identity!.user.username, req.ip ?? '');
    res.status(204).end();
  });

  const workspace = createMcpWorkspace(gateway, credentials);
  const handler = createMcpHandler(
    ({ authInfo, requestInfo }) => {
      if (!authInfo || !requestInfo) throw new Error('Missing authorized MCP request');
      return createMonitorMcpTools(workspace, authInfo.clientId, requestInfo.signal);
    },
    { legacy: 'stateless', maxRequestBodySize: MAX_JSON_BODY, maxSubscriptions: 0 },
  );

  const node = toNodeHandler(
    {
      async fetch(request, options) {
        const header = request.headers.get('authorization');
        const credentialId = credentials.authenticate(header);
        if (!credentialId)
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
        const response = await handler.fetch(request, {
          ...options,
          authInfo: { clientId: credentialId, token: header!.slice(7), scopes: [] },
        });
        response.headers.set('Cache-Control', 'no-store');
        return response;
      },
    },
    { maxRequestBodySize: MAX_JSON_BODY },
  );
  app.all('/mcp', (req, res) => node(req, res, req.body));
  return handler.close;
}
