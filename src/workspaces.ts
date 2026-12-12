export const HOST_RESOURCE_INTERVAL_MS = 5000;
export const HOST_RESOURCE_STALE_MS = 15000;
export const WORKSPACE_PING_TIMEOUT_MS = 5000;
export const WORKSPACE_PING_LIMIT_MS = 12000;
export type WorkspaceLatency = { connectionId: string; rttMs: number };
export type WorkspaceProbe = {
  connectionId: string;
  state: 'pong' | 'slow' | 'timeout' | 'offline' | 'busy' | 'failed';
  elapsedMs?: number;
  writeMs?: number;
  bufferedBytes?: number;
  resourceAgeMs?: number;
  reporting?: HostResourceSample['reporting'];
};

export const CLIENT_UPDATE_TIMEOUT_MS = 26 * 60_000;
export const clientUpdatePhases = [
  'pulling',
  'installing',
  'building',
  'restarting',
  'succeeded',
  'failed',
] as const;
export type ClientUpdatePhase = (typeof clientUpdatePhases)[number];
export type UpdateStatus = { phase: ClientUpdatePhase | 'requested'; message?: string };
export type ClientUpdateStatus = UpdateStatus;

export function clientUpdateInProgress(status?: ClientUpdateStatus) {
  return !!status && status.phase !== 'succeeded' && status.phase !== 'failed';
}

export type HostResourceSample = {
  sampledAt: number;
  reporting?: { timerDelayMs: number; sendSkips: number; peakBufferedBytes: number };
  cpuPercent: number | null;
  memory: { totalBytes: number; usedBytes: number; usedPercent: number } | null;
  uptimeSeconds?: number;
};

export type WorkspaceResources = HostResourceSample & {
  /** Age at the time of the HTTP response, measured by Server's clock. */
  ageMs: number;
};

export type ManagedWorkspace = {
  id: string;
  name: string;
  online: boolean;
  connectionId?: string;
  createdAt: number;
  lastSeen: number | null;
  hostname: string;
  platform: string;
  buildCommitAt?: number | null;
  workspaceProcessCleanup?: boolean;
  approvalStatus?: boolean;
  clientUpdateSupported?: boolean;
  clientUpdate?: ClientUpdateStatus;
  resources?: WorkspaceResources | null;
};
