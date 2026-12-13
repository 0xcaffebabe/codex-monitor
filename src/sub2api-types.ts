export const legacySub2ApiEndpointId = 'legacy';

export type Sub2ApiEndpoint = {
  id: string;
  name: string;
  baseUrl: string;
  version: string;
};

export type Sub2ApiSettings = {
  endpoints: Sub2ApiEndpoint[];
};

export type Sub2ApiAccountType = 'oauth' | 'setup-token';

export const sub2ApiWindowLabels = { fiveHour: '5 小时', sevenDay: '7 天' } as const;

export type Sub2ApiPage<T> = {
  items: T[];
  total: number;
  pageSize: number;
  warning?: string;
};

export type Sub2ApiQuota = {
  label: string;
  usedPercent: number | null;
  resetsAt: string | null;
  requests: number | null;
  tokens: number | null;
};

export type Sub2ApiAccount = {
  id: number;
  name: string;
  platform: string;
  status: string;
  updatedAt: string | null;
  quotas: Sub2ApiQuota[];
  quotaUnavailable: boolean;
};

export type Sub2ApiCredits = {
  balance: string | null;
  hasCredits: boolean;
  unlimited: boolean;
};

export type Sub2ApiAccountDetails = {
  credits: Sub2ApiCredits | null;
  resetCredits: { available: number; remaining: number | null; expirations: string[] } | null;
};

export type Sub2ApiSubscriptionAccount = Sub2ApiAccount & {
  details: Sub2ApiAccountDetails | null;
  detailsError: string | null;
};

export type Sub2ApiSnapshotStatus = {
  collectedAt: string | null;
  collectionError: string | null;
};

export type Sub2ApiAccountPage = Sub2ApiPage<Sub2ApiSubscriptionAccount> & Sub2ApiSnapshotStatus;

export type Sub2ApiWindowUsage = {
  fiveHour: number | null;
  sevenDay: number | null;
  resetAtMs: Record<keyof typeof sub2ApiWindowLabels, number | null>;
};

export type Sub2ApiSummaryAccount = Sub2ApiWindowUsage &
  Pick<Sub2ApiAccount, 'id' | 'name' | 'platform' | 'quotaUnavailable'> & {
    endpointId: string;
  };

export type Sub2ApiSummary = {
  endpoints: (Sub2ApiSnapshotStatus & Pick<Sub2ApiEndpoint, 'id' | 'name'>)[];
  highest: Sub2ApiWindowUsage;
  highestEndpointIds: Record<keyof typeof sub2ApiWindowLabels, string | null>;
  accounts: Sub2ApiSummaryAccount[];
};

export type Sub2ApiKeyUsage = {
  id: number;
  name: string;
  requests: number;
  tokens: number;
  actualCost: number | null;
};

export type Sub2ApiCallRecord = {
  id: number;
  createdAt: string;
  user: { id: number; name: string | null };
  apiKey: { id: number; name: string | null };
  account: { id: number; name: string | null } | null;
  group: { id: number; name: string | null } | null;
  model: string;
  upstreamModel: string | null;
  inboundEndpoint: string | null;
  upstreamEndpoint: string | null;
  requestType: string | null;
  billingMode: string | null;
  billingType: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  actualCost: number | null;
  durationMs: number | null;
  firstTokenMs: number | null;
  ipAddress: string | null;
};
