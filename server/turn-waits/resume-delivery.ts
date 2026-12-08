import { z } from 'zod';
import type { WorkspaceGateway } from '../workspaces/gateway.js';
import { mainNodeResumeRoute, type MainNodeResumeInput } from './managed-protocol.js';
import { deliveryStates } from './protocol.js';

const receipt = z.object({
  requestId: z.uuid(),
  threadId: z.uuid().optional(),
  state: z.enum(deliveryStates),
});

export function createResumeDelivery(
  gateway: Pick<WorkspaceGateway, 'requestJson' | 'turnWaitConnection'>,
) {
  return async (
    workspaceId: string,
    input: MainNodeResumeInput,
    authorize: Parameters<WorkspaceGateway['requestJson']>[1],
    signal: AbortSignal,
  ) => {
    const retry = { state: 'retry' } as const;
    const connection = gateway.turnWaitConnection(workspaceId);
    if (connection === 'missing') return { state: 'failed', error: 'workspace_not_found' } as const;
    if (connection === 'offline') return retry;
    if (connection === 'legacy')
      return { state: 'failed', error: 'client_upgrade_required' } as const;

    // Reconcile the Client receipt before every retry. Submission uses the same
    // request ID and payload, even when the previous HTTP response was lost.
    let result = await gateway.requestJson(
      workspaceId,
      authorize,
      'GET',
      '/api/control/requests/' + input.requestId,
      undefined,
      signal,
    );
    if (signal.aborted) return retry;
    if (result.status === 404) {
      result = await gateway.requestJson(
        workspaceId,
        authorize,
        'POST',
        mainNodeResumeRoute,
        input,
        signal,
      );
      if (signal.aborted) return retry;
    }
    const parsed = receipt.safeParse(result.body);
    if (parsed.success) {
      const data = parsed.data;
      if (
        data.requestId !== input.requestId ||
        (data.threadId && data.threadId !== input.sessionId)
      )
        return { state: 'unknown', error: 'receipt_mismatch' } as const;
      switch (data.state) {
        case 'queued':
        case 'pending':
          return { state: 'queued' } as const;
        case 'succeeded':
          return { state: 'sent' } as const;
        case 'failed':
        case 'cancelled':
          return { state: 'failed', error: 'delivery_' + data.state } as const;
        case 'unknown':
          return { state: 'unknown', error: 'delivery_unknown' } as const;
      }
    }
    if (
      result.status === 400 ||
      result.status === 403 ||
      result.status === 404 ||
      result.status === 409
    )
      return { state: 'failed', error: 'parent_submission_rejected' } as const;
    return retry;
  };
}
