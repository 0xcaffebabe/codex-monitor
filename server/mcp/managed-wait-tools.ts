import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Identity } from '../authorization.js';
import {
  managedWaitInput,
  managedWaitStatus,
  registerTurnWaitTool,
} from '../turn-waits/managed-protocol.js';
import type { ManagedTurnWaits } from '../turn-waits/managed.js';
import { mcpCallOrigin } from './main-node-origin.js';
import { readOnly, toolError, toolResult, write } from './results.js';
import type { createMcpWorkspace } from './workspace.js';

export function registerManagedWaitTools(
  server: McpServer,
  workspace: Pick<ReturnType<typeof createMcpWorkspace>, 'verifyManagedWait'>,
  managed: Pick<ManagedTurnWaits, 'register' | 'status'>,
  authorize: () => Identity | null,
  signal: AbortSignal,
  header: string | null,
) {
  const revoked = () => toolError('TOKEN_REVOKED', 'MCP token 已换发或撤销。');
  server.registerTool(
    registerTurnWaitTool,
    {
      description:
        'Register a durable batch from the verified current Main Node turn. The Server resumes Main Node for a new approval or input blocker on any exact target, and when all targets are terminal. Reuse the batchId and targets on retry. After registration, finish the current turn.',
      inputSchema: managedWaitInput,
      outputSchema: managedWaitStatus,
      annotations: { ...write, destructiveHint: false },
    },
    async (input, ctx) => {
      if (!authorize()) return revoked();
      const origin = mcpCallOrigin(header, ctx.mcpReq._meta);
      const verified = await workspace.verifyManagedWait(origin, input, authorize, signal);
      if ('operation' in verified) return toolError(verified.code, verified.message);
      const identity = authorize();
      if (!identity) return revoked();
      signal.throwIfAborted();
      const result = managed.register(input, { ...verified, credentialId: identity.sessionId });
      return 'code' in result ? toolError(result.code, result.message) : toolResult(result);
    },
  );
  server.registerTool(
    'codex_monitor_get_turn_wait',
    {
      description:
        'Inspect the registered Main Node batch, exact target states and recorded continuation receipts using its batchId.',
      inputSchema: z.strictObject({ batchId: z.uuid() }),
      outputSchema: managedWaitStatus,
      annotations: readOnly,
    },
    ({ batchId }) => {
      if (!authorize()) return revoked();
      const result = managed.status(batchId);
      return result ? toolResult(result) : toolError('NOT_FOUND', '找不到此托管等待批次。');
    },
  );
}
