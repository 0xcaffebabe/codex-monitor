import type { RequestHandler } from 'express';
import type { Identity } from '../authorization.js';
import { fail } from './access.js';

export type OperationActor = { identity: Identity; ip: string };

export class OperationError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

export function sendOperation(
  run: (req: Parameters<RequestHandler>[0], signal: AbortSignal) => unknown,
  status = 200,
): RequestHandler {
  return async (req, res) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const value = await run(req, controller.signal);
      if (!controller.signal.aborted) res.status(status).json(value);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!(error instanceof OperationError)) throw error;
      if (error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
      fail(res, error.status, error.message);
    } finally {
      res.off('close', abort);
    }
  };
}
