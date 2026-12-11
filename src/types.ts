import type { SessionFileLink } from './file-preview-types.js';

export type SessionStatus =
  'running' | 'waiting' | 'completed' | 'interrupted' | 'failed' | 'idle' | 'stale';
export type SessionTurnActivity = {
  status: Extract<SessionStatus, 'running' | 'completed' | 'failed' | 'interrupted'>;
  updatedAt?: number;
};
export const reasoningEfforts = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];
export type CodexModel = {
  model: string;
  displayName: string;
  supportedReasoningEfforts: ReasoningEffort[];
};
export type SessionModelSettings = {
  model?: string;
  thinking?: ReasoningEffort;
};
export type SessionMessageSettings = SessionModelSettings & {
  channel?: 'desktop';
  permissionMode?: import('./approval-types').SessionPermissionMode;
};
export type SessionCreationSettings = SessionMessageSettings;
export interface Session {
  id: string;
  title: string;
  cwd: string;
  project: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  model: string;
  tokens: number;
  preview: string;
  status: SessionStatus;
  statusSource: string;
  parentId?: string;
  latestTurn?: string;
  hasPendingApproval?: true;
}
export interface SessionImageRef {
  id: string;
  name: string;
  index?: number;
  offset?: number;
  source?: 'computer-use';
}
export interface TimelineEvent {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'reasoning' | 'system' | 'plan';
  timestamp: number;
  lastActivityAt?: number;
  text: string;
  name?: string;
  title?: string;
  callId?: string;
  output?: string;
  status?: string;
  phase?: string;
  durationMs?: number;
  turnId?: string;
  transient?: boolean;
  image?: SessionImageRef;
  images?: SessionImageRef[];
  files?: SessionFileLink[];
  computerUse?: boolean;
}

const browserCompletionPrefix = '::browser-complete{title=';

export function browserCompletionTitle(
  event: Pick<TimelineEvent, 'kind' | 'phase' | 'text'>,
): string | undefined {
  if (event.kind !== 'assistant' || event.phase !== 'commentary') return;
  const marker = event.text.trim();
  if (!marker.startsWith(browserCompletionPrefix + '"') || !marker.endsWith('"}')) return;
  try {
    const title: string = JSON.parse(marker.slice(browserCompletionPrefix.length, -1));
    return title.trim() || undefined;
  } catch {
    return;
  }
}

export type TimelineActivitySummary = {
  eventId: string;
  tools: number;
  reasoning: number;
  failed: number;
  running: boolean;
  timeRange?: { startAt: number; endAt: number };
};

export type TimelineAnchor = { eventId?: string; turnId?: string };

export function findTimelineAnchor(events: readonly TimelineEvent[], anchor: TimelineAnchor) {
  if (anchor.eventId) return events.find((event) => event.id === anchor.eventId);
  return events.find((event) => event.turnId === anchor.turnId && event.kind === 'user') ??
    events.find((event) => event.turnId === anchor.turnId);
}

export const isTimelineActivity = (event: TimelineEvent) =>
  !event.image && (event.kind === 'tool' || event.kind === 'reasoning');
export const isToolRunning = (event: TimelineEvent) =>
  ['inProgress', 'in_progress', 'running'].includes(event.status || '');

export function canGroupTimelineActivity(first: TimelineEvent, next: TimelineEvent) {
  return isTimelineActivity(next) && first.turnId === next.turnId;
}

export function summarizeTimelineActivity(events: readonly TimelineEvent[]): TimelineActivitySummary {
  const tools = events.filter((event) => event.kind === 'tool');
  let startAt = Infinity;
  let endAt = 0;
  for (const { timestamp, lastActivityAt } of events) {
    if (timestamp > 0 && timestamp <= 8.64e15) {
      startAt = Math.min(startAt, timestamp);
      endAt = Math.max(endAt, timestamp);
    }
    if (lastActivityAt && lastActivityAt > 0 && lastActivityAt <= 8.64e15)
      endAt = Math.max(endAt, lastActivityAt);
  }
  return {
    eventId: events[0].id,
    tools: tools.length,
    reasoning: events.filter((event) => event.kind === 'reasoning').length,
    failed: tools.filter((event) => event.status === 'failed').length,
    running: tools.some(isToolRunning),
    ...(endAt > 0 && { timeRange: { startAt: Math.min(startAt, endAt), endAt } }),
  };
}

export function latestTimelineActivity(events: readonly TimelineEvent[]) {
  const last = events.findLastIndex(isTimelineActivity);
  if (last === -1) return undefined;
  let first = last;
  while (first > 0 && canGroupTimelineActivity(events[last], events[first - 1])) first--;
  return { first, events: events.slice(first, last + 1) };
}

export interface ComputerUseStep {
  id: string;
  timestamp: number;
  title: string;
  status: string;
  durationMs?: number;
  url?: string;
  pageTitle?: string;
  text?: string;
  screenshots: number;
}
export interface ComputerUsePage {
  sessionId: string;
  steps: ComputerUseStep[];
  total: number;
  before: number | null;
  version: string;
  warnings: string[];
}
export interface SessionPage {
  session: Session;
  reasoningEffort?: string;
  events: TimelineEvent[];
  total: number;
  before: number | null;
  version: string;
  warnings: string[];
  context?: SessionContext;
  hasComputerUse?: boolean;
  hasProcessCleanup?: boolean;
  turnTiming?: SessionTurnTiming;
  selectedTurn?: SessionTurnActivity & { turnId: string };
  reconnect?: SessionReconnect;
}

/** Client's display projection, with the original exclusive history cursors. */
export type RecentSessionDetail = {
  page: Omit<SessionPage, 'events' | 'selectedTurn'>;
  rows: { ordinal: number; timestamp: number; event?: TimelineEvent }[];
  live: TimelineEvent[];
};

export type SessionProcessSelection = { pid: number; token: string };
export type SessionProcess = SessionProcessSelection & { name: string };
export type SessionProcessPreview = { revision: string; processes: SessionProcess[] };
export type WorkspaceProcessGroup = SessionProcessPreview & {
  session: Pick<Session, 'id' | 'title' | 'project' | 'status'>;
};
export type WorkspaceProcessPreview = { groups: WorkspaceProcessGroup[]; truncated: boolean };
export type SessionProcessResult = {
  pid: number;
  status: 'stopped' | 'skipped' | 'failed';
};

export type LarkNowRead = { kind: 'list'; offset: number } | { kind: 'detail'; sessionId: string };
export type LarkNowSession = Pick<Session, 'id' | 'title' | 'project' | 'status' | 'updatedAt'>;
export type LarkNowResult =
  | { kind: 'list'; sessions: LarkNowSession[]; total: number }
  | { kind: 'detail'; session: LarkNowSession; activity: LarkNowActivity[] }
  | { kind: 'missing' };
export type LarkNowActivity = Pick<TimelineEvent, 'timestamp' | 'text'> & {
  kind: 'user' | 'assistant' | 'tool' | 'plan';
};

export interface SessionTurnTiming {
  startedAt: number;
  finishedAt: number | null;
}
export interface SessionReconnect {
  turnId: string;
  message: string;
  details?: string;
}
export interface PendingSession {
  state: 'syncing';
}
export interface SessionContext {
  compactionCount?: number;
  usedTokens: number | null;
  limitTokens: number | null;
  percent: number | null;
  updatedAt: number | null;
}
export interface OutlineEntry {
  id: string;
  turnId?: string;
  ordinal: number;
  timestamp: number;
  prompt: string;
  reply: string;
  tools: number;
  status: SessionStatus;
}
export interface SessionOutline {
  sessionId: string;
  entries: OutlineEntry[];
  version: string;
}
export interface Overview {
  total: number;
  running: number;
  today: number;
  projects: { name: string; path: string; count: number }[];
  source: {
    available: boolean;
    home: string;
    database: boolean;
    history: boolean;
    warnings: string[];
  };
  updatedAt: number;
}
export interface User {
  id: string;
  username: string;
  role: 'admin' | 'viewer';
}
export type LarkStartTarget = { alias: string; workspaceId: string; projectId: string; projectName?: string };
export type LarkStartSettings = { targets: LarkStartTarget[] };

export interface NotificationSettings {
  completionMode: 'watched' | 'all';
  enabled: boolean;
  provider: 'lark';
  appRegion: 'lark' | 'feishu';
  appId: string;
  appSecretConfigured: boolean;
  replyOpenIds: string[];
  larkStart: LarkStartSettings;
  replyConnection?: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed';
  publicUrl: string;
  monitorError: string;
}
export interface NotificationDelivery {
  id: string;
  workspaceId: string | null;
  workspaceName: string | null;
  kind: 'test' | 'session.completed' | 'session.failed' | 'session.input_required';
  sessionId: string | null;
  title: string;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
  attempts: number;
  error: string;
  larkReadStatus?: string;
  createdAt: number;
  sentAt: number | null;
}
export interface CompletionNotification {
  id: number;
  workspaceId: string;
  workspaceName: string;
  sessionId: string;
  title: string;
  completedAt: number;
  status?: 'completed' | 'failed';
  mainNode?: MainNodeCompletion;
  managingSession?: MainNodeManagingSession;
}
export type MainNodeManagingSession = { workspaceId: string; projectId: string; sessionId: string };
export interface MainNodeCompletion {
  turnId: string;
  origin?: { sessionId: string; turnId: string };
  issueCount: number;
  issues: {
    workspaceId: string;
    requestId: string;
    sessionId?: string;
    turnId?: string;
    status: 'failed' | 'interrupted' | 'cancelled' | 'delivery_failed' | 'workspace_not_found';
  }[];
  resumeFailed?: true;
}
export interface CompletionNotificationSnapshot {
  generation: string;
  revision: number;
  notifications: CompletionNotification[];
}
export interface UsageSummary {
  requests: number;
  sessions: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  unpricedRequests: number;
  cacheHitRate: number | null;
  firstTokenMs: number | null;
  firstTokenSamples: number;
  tps: number | null;
  tpsSamples: number;
}
export interface UsageRequest {
  id: string;
  sessionId: string;
  sessionTitle: string;
  project: string;
  model: string;
  timestamp: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
  durationMs: number | null;
  firstTokenMs: number | null;
  tps: number | null;
}
export interface UsageData {
  summary: UsageSummary;
  models: {
    model: string;
    requests: number;
    tokens: number;
    costUsd: number;
    unpricedRequests: number;
  }[];
  days: { date: string; tokens: number; requests: number; costUsd: number }[];
  hours: { timestamp: number; tokens: number; requests: number }[];
  requests: UsageRequest[];
  total: number;
  offset: number;
  availableModels: string[];
  scan: {
    running: boolean;
    completed: number;
    files: number;
    updatedAt: number;
    errors: number;
    invalidLines: number;
    uncertainRecords: number;
  };
  warnings: string[];
}
