import type { SessionProcessResult } from '../src/types.js';

export const sessionProcessLimit = 64;
export type SessionProcessIdentity = { pid: number; sessionId: string; identity: string };
export type SessionProcessCandidate = SessionProcessIdentity & { name: string };
export type SessionProcessAdapter = {
  scan(signal: AbortSignal, sessionId?: string): Promise<SessionProcessCandidate[]>;
  stop(targets: SessionProcessIdentity[], signal: AbortSignal): Promise<SessionProcessResult[]>;
};
