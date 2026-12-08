export const sessionPermissionModes = [
  'inherit',
  'read-only',
  'workspace-write',
  'workspace-write-network',
  'danger-full-access',
] as const;
export type SessionPermissionMode = (typeof sessionPermissionModes)[number];
export type ApprovalDecision = 'accept' | 'decline';
export type ApprovalRequest = {
  id: string;
  threadId: string;
  turnId: string;
  itemId?: string;
  kind: 'command' | 'file-change' | 'permissions' | 'mcp-tool-call';
  title: string;
  reason?: string;
  details: { label: string; value: string }[];
  scope: string;
  canAccept: boolean;
  createdAt: number;
  expiresAt: number;
  revision?: number;
  state: 'pending' | 'answered' | 'expired' | 'cancelled';
  decision?: ApprovalDecision;
};
export type ApprovalReceipt = Pick<ApprovalRequest, 'id' | 'threadId' | 'turnId' | 'state' | 'decision'>;
export interface ApprovalControl {
  list(threadId?: string): ApprovalRequest[];
  pendingThreadIds(): ReadonlySet<string>;
  settled(): ApprovalReceipt[];
  get(threadId: string, id: string): ApprovalRequest;
  answer(threadId: string, id: string, decision: ApprovalDecision): ApprovalRequest;
}

// Effective App Server settings transported between the Server and workspace Clients.
export type InheritedPermissions = {
  sandbox:
    | { type: 'dangerFullAccess' }
    | { type: 'readOnly'; networkAccess: boolean }
    | {
        type: 'workspaceWrite';
        networkAccess: boolean;
        excludeTmpdirEnvVar: boolean;
        excludeSlashTmp: boolean;
      };
  approvalPolicy:
    | 'on-request'
    | 'untrusted'
    | 'never'
    | {
        granular: {
          sandbox_approval: boolean;
          rules: boolean;
          mcp_elicitations: boolean;
          request_permissions: boolean;
          skill_approval: boolean;
        };
      };
  approvalsReviewer: 'user' | 'auto_review';
};
