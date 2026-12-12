/** Control responses shared by workspace services and browser consumers. */
export type Project = { id: string; name: string; path: string };

export type MainNodeTarget = {
  workspaceId: string;
  projectId: string;
  projectName: string;
  projectPath: string;
  revision: string;
};

export type MainNodeSettings = {
  target: MainNodeTarget | null;
  workspace: import('./workspaces').ManagedWorkspace | null;
};

export type ProjectMemoryTopic = {
  id: string;
  name: string;
  scope: string;
  shortTermPath?: string;
  longTermPath?: string;
};

export type ProjectMemoryTopics = { topics: ProjectMemoryTopic[] };

export type MainNodeMergeCandidate = Pick<
  import('./types').Session,
  'id' | 'title' | 'cwd' | 'project' | 'preview' | 'status' | 'updatedAt' | 'archived' | 'parentId' | 'hasPendingApproval'
>;
export type MainNodeMergeCandidates = { candidates: MainNodeMergeCandidate[]; nextOffset: number | null };
export type MainNodeMergeRequest = { requestId: string; sourceId: string };
export type MainNodeMergeReceipt = MainNodeMergeRequest & {
  recipientId: string;
  managerId: string;
  delivery: {
    requestId: string;
    state: 'pending' | 'queued' | 'succeeded' | 'failed' | 'unknown';
    error?: string;
  };
};

export const MAIN_NODE_EXECUTION_PAGE_SIZE = 10;
export const MAIN_NODE_EXECUTION_COUNT_BATCH_SIZE = 60;
export const MAIN_NODE_EXECUTION_PREVIEW_LENGTH = 240;
export const MAIN_NODE_OVERVIEW_MARKDOWN_LIMIT = 4096;

export function mainNodeExecutionPreview(text: string) {
  const line = text.replace(/\s+/gu, ' ').trim();
  const characters = Array.from(line.slice(0, (MAIN_NODE_EXECUTION_PREVIEW_LENGTH + 1) * 2));
  return characters.length > MAIN_NODE_EXECUTION_PREVIEW_LENGTH
    ? `${characters.slice(0, MAIN_NODE_EXECUTION_PREVIEW_LENGTH - 1).join('').trimEnd()}…`
    : line;
}

export type MainNodeExecutionLink = {
  workspaceId: string;
  sessionId: string;
  originTurnId: string;
  originSessionId?: string;
  dispatchedAt: number;
  dispatchCount: number;
  dispatches?: MainNodeDispatchReference[];
};

export type MainNodeDispatchReference = {
  requestId: string;
  originTurnId: string;
  originSessionId?: string;
  dispatchedAt: number;
  turnId?: string;
};

export type MainNodeLatestActivity = { text: string; occurredAt: number; markdown?: string };
export type MainNodeOverviewToolCall = { eventId: string; occurredAt?: number };

export type MainNodeExecutionTurn = import('./types').SessionTurnActivity & {
  latestActivity?: MainNodeLatestActivity;
  latestProcess?: import('./types').TimelineActivitySummary;
};

export type MainNodeExecutionDelivery = 'queued' | 'unconfirmed' | 'turn-unconfirmed';

export type MainNodeExecutionBinding =
  | { state: 'turn'; turnId: string; managing: boolean; activity?: MainNodeExecutionTurn }
  | {
      state: 'historical' | 'syncing';
      delivery?: MainNodeExecutionDelivery;
      previousTurn?: { turnId: string; activity?: MainNodeExecutionTurn };
    };

export function usesMainNodeSessionActivity(binding: MainNodeExecutionBinding) {
  return binding.state !== 'turn' &&
    (binding.delivery === 'turn-unconfirmed' || (binding.state === 'historical' && !binding.delivery));
}

export type MainNodeExecutionTarget = Pick<
  import('./types').Session,
  'title' | 'project' | 'status'
> & {
  updatedAt?: number;
  latestActivity?: MainNodeLatestActivity;
  latestProcess?: import('./types').TimelineActivitySummary;
  latestToolCall?: MainNodeOverviewToolCall;
  context?: import('./types').SessionContext;
  interaction?: import('./attention-types').PendingSessionInteraction;
  latestTurn?: string;
  archived?: boolean;
};

export type MainNodeExecution = MainNodeExecutionLink & {
  workspaceName: string | null;
  binding?: MainNodeExecutionBinding;
  target:
    | { state: 'available'; session: MainNodeExecutionTarget }
    | { state: 'offline' | 'missing-workspace' | 'missing-session' | 'upgrade' | 'unavailable' };
};

type MainNodeExecutionSourceUnavailable = {
  state: 'source-offline' | 'source-upgrade' | 'source-unavailable';
};

export type MainNodeExecutions =
  | {
      state: 'available';
      records: MainNodeExecution[];
      hasMore: boolean;
      limited: boolean;
      deliveryIssues?: {
        workspaceName: string;
        requestId: string;
        originTurnId: string;
        originSessionId?: string;
        state: 'failed' | 'cancelled' | 'offline' | 'queued' | 'unconfirmed';
      }[];
    }
  | MainNodeExecutionSourceUnavailable;

export type MainNodeExecutionCount = { count: number; limited: boolean; managingSessionId?: string };
export type MainNodeExecutionActivity = { running: boolean; updatedAt?: number };
export type MainNodeExecutionProjects = { locations: string[]; total: number };
export type MainNodeExecutionCounts =
  | {
      state: 'available';
      counts: Record<string, MainNodeExecutionCount>;
      activities?: Record<string, MainNodeExecutionActivity>;
      projects?: Record<string, MainNodeExecutionProjects>;
    }
  | MainNodeExecutionSourceUnavailable;

export type MainNodeSession = import('./types').Session & {
  executionState: MainNodeExecutionCounts['state'];
  executionCount?: MainNodeExecutionCount;
  executionActivity?: MainNodeExecutionActivity;
  executionProjects?: MainNodeExecutionProjects;
  managingSessionId?: string;
};

export type MainNodeOverviewFilter = 'all' | 'pending' | 'running' | 'archived';
export type MainNodeOverviewBlocker = { kind: 'approval' | 'input'; reason?: string };
export type MainNodeOverviewChild = Pick<MainNodeExecution, 'workspaceId' | 'sessionId' | 'workspaceName'> & {
  cachedProgress?: MainNodeLatestActivity;
  target: MainNodeExecution['target'] | { state: 'syncing' };
  binding: MainNodeExecutionBinding;
  blocker?: MainNodeOverviewBlocker;
  matchesSearch?: boolean;
};
export type MainNodeOverviewLink = Pick<MainNodeOverviewChild, 'workspaceId' | 'sessionId' | 'binding'> & {
  managedWaiting?: true;
  reportedBlocker?: MainNodeOverviewBlocker;
};
type MainNodeOverviewParent = {
  parent: MainNodeSession & { lastUserMessageAt?: number };
  associationsComplete: boolean;
  unconfirmedDelivery: boolean;
  queuedDeliveries?: number;
  deliveryFailure?: 'failed' | 'cancelled';
  blocker?: MainNodeOverviewBlocker;
};
export type MainNodeOverviewBase = {
  snapshot: string;
  groups: (MainNodeOverviewParent & { links: MainNodeOverviewLink[] })[];
  workspaces: { id: string; name: string | null; online: boolean; lookupKey: string }[];
};
export type MainNodeOrdinarySession = Pick<import('./types').Session,
  'id' | 'title' | 'project' | 'createdAt' | 'updatedAt' | 'status' | 'archived'> & { lastUserMessageAt?: number };

export function compareOverviewSessions(left: MainNodeOrdinarySession, right: MainNodeOrdinarySession) {
  return (right.lastUserMessageAt ?? right.createdAt) - (left.lastUserMessageAt ?? left.createdAt) ||
    right.createdAt - left.createdAt || left.id.localeCompare(right.id);
}

export type MainNodeOverviewWorkspace = {
  standalone?: MainNodeOrdinarySession[];
  targets: Record<string, MainNodeExecution['target']>;
  turns: Record<string, MainNodeExecutionTurn>;
  blockers: Record<string, MainNodeOverviewBlocker>;
};
type MainNodeOverviewProgressSummary = Pick<MainNodeExecutionTarget, 'latestActivity' | 'latestProcess' | 'latestToolCall'>;
export type MainNodeOverviewProgress = {
  parents: Record<string, MainNodeOverviewProgressSummary>;
  sessions?: Record<string, MainNodeOverviewProgressSummary>;
};
// These keys are local to one workspace response. A session can have multiple dispatch turns.
export const mainNodeOverviewTurnKey = (sessionId: string, turnId: string) => `${sessionId}:${turnId}`;
export const MAIN_NODE_OVERVIEW_PROGRESS_BATCH_SIZE = 1000;

export type MainNodeOverviewGroup = MainNodeOverviewParent & {
  children: MainNodeOverviewChild[];
  managedWaiting: boolean;
  active: boolean;
  pendingCount: number;
  runningCount: number;
  matchedChild: boolean;
  progress?: MainNodeLatestActivity;
  latestToolCall?: MainNodeOverviewToolCall;
};
export type MainNodeStandaloneRow = {
  offline?: boolean;
  session: MainNodeOrdinarySession;
  workspaceId: string;
  workspaceName: string;
  blocker?: MainNodeOverviewBlocker;
  progress?: MainNodeLatestActivity;
  latestToolCall?: MainNodeOverviewToolCall;
};
export type MainNodeOverviewPage = {
  groups: (MainNodeOverviewGroup | MainNodeStandaloneRow)[];
  counts: Record<MainNodeOverviewFilter, number>;
  searchIncomplete: boolean;
};

export function mainNodeSessionPresentation<T extends { status?: import('./types').SessionStatus; updatedAt: number }>(
  session: T,
  activity?: MainNodeExecutionActivity,
) {
  const parentActive = session.status === 'running' || session.status === 'waiting';
  return activity
    ? {
        ...session,
        status: activity.running ? 'running' as const : session.status,
        updatedAt: parentActive ? session.updatedAt : (activity.updatedAt ?? session.updatedAt),
      }
    : session;
}

export type McpSettings = { issuedAt: number | null };
export type IssuedMcpToken = { issuedAt: number; token: string };

export type SessionGoal = {
  objective: string;
  status: string;
  tokensUsed?: number;
  timeUsedSeconds?: number;
};

export type TurnDispatch = {
  threadId: string;
  turnId?: string;
  turnCandidateId?: string;
};

export type Receipt = {
  state: string;
  requestId?: string;
  threadId?: string;
  turnId?: string;
  turnCandidateId?: string;
  mode?: 'append' | 'start' | 'create' | 'compact' | 'interrupt' | 'goal' | 'help';
  message?: string;
  error?: string;
  goal?: SessionGoal | null;
  acceptedAt?: number;
  queueCheckedAt?: number;
  goalObjective?: string;
  goalState?: 'pending' | 'saved' | 'failed' | 'unknown' | 'conflict';
  goalError?: string;
};
