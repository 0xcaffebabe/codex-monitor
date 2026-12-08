import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mainNodeOriginHeader, type MainNodeOriginRequest } from './main-node-permissions.js';
import type { NativeRpc } from './native.js';

type Runtime = Pick<NativeRpc, 'request'>;
type Call = { turnId: string; requestId: string; workspaceId: string };

export class NativeMcpOrigin {
  private origins = new WeakMap<
    Runtime,
    {
      key: string;
      threadId: string;
      cwd: string;
      file?: string;
      calls: Map<string, Call>;
    }
  >();

  constructor(private workspaceId: string | undefined) {}

  async prepare(runtime: Runtime, cwd: string | undefined) {
    if (!this.workspaceId || !cwd) return;
    const result = await runtime.request('config/read', { cwd }).catch(() => null);
    const server = result?.config?.mcp_servers?.['codex-monitor'];
    if (server?.enabled === false || typeof server?.url !== 'string') return;
    const url = URL.parse(server.url);
    if (!url || !['http:', 'https:'].includes(url.protocol) || !url.pathname.endsWith('/mcp'))
      return;
    const key = randomBytes(32).toString('base64url');
    return {
      key,
      config: {
        ['mcp_servers.codex-monitor.http_headers.' + mainNodeOriginHeader]:
          this.workspaceId + '.' + key,
      },
    };
  }

  attach(runtime: Runtime, threadId: string, result: unknown, prepared?: { key: string }) {
    const response = result as { cwd?: unknown; thread?: { id?: unknown; path?: unknown } };
    if (!prepared || response?.thread?.id !== threadId || typeof response.cwd !== 'string') return;
    this.origins.set(runtime, {
      key: prepared.key,
      threadId,
      cwd: response.cwd,
      file: typeof response.thread.path === 'string' ? response.thread.path : undefined,
      calls: new Map(),
    });
  }

  notification(runtime: Runtime, id: string, method: string, params: any) {
    const origin = this.origins.get(runtime);
    if (!origin || origin.threadId !== id || id !== params?.threadId) return;
    const item = params.item;
    if (method === 'turn/completed') origin.calls.clear();
    if (item?.type !== 'mcpToolCall' || item.tool !== 'codex_monitor_create_session') return;
    if (method === 'item/completed') origin.calls.delete(item.id);
    if (
      method === 'item/started' &&
      item.server === 'codex-monitor' &&
      typeof item.id === 'string' &&
      typeof params.turnId === 'string' &&
      typeof item.arguments?.requestId === 'string' &&
      typeof item.arguments?.workspaceId === 'string' &&
      origin.calls.size < 32
    )
      origin.calls.set(item.id, {
        turnId: params.turnId,
        requestId: item.arguments.requestId,
        workspaceId: item.arguments.workspaceId,
      });
  }

  locate(runtime: Runtime, request: MainNodeOriginRequest) {
    const origin = this.origins.get(runtime);
    if (!origin || origin.threadId !== request.threadId) return;
    const key = request.key;
    const bound = !!key && timingSafeEqual(Buffer.from(key), Buffer.from(origin.key));
    const call = bound && origin.calls.get(request.callId ?? '');
    const matches =
      call &&
      call.turnId === request.turnId &&
      call.requestId === request.requestId &&
      call.workspaceId === request.workspaceId;
    return {
      cwd: origin.cwd,
      bound,
      call: matches ? { file: origin.file } : undefined,
    };
  }
}
