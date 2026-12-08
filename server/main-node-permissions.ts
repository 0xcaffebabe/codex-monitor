import path from 'node:path';
import { z } from 'zod';
import type { InheritedPermissions } from '../src/approval-types.js';
import { mainNodeResumeRoute } from './turn-waits/managed-protocol.js';

export const mainNodeOriginHeader = 'x-codex-monitor-origin';
export const mainNodeOriginRoute = '/api/control/main-node-origin';
export const mainNodeChildRoute = '/api/control/main-node-child';

export function mainNodeInternalRoute(pathname: string) {
  const route = pathname.toLowerCase();
  return route === mainNodeOriginRoute || route === mainNodeChildRoute || route === mainNodeResumeRoute;
}

export function projectPathKey(directory: string) {
  const resolved = path.resolve(directory);
  return process.platform === 'win32' ? path.toNamespacedPath(resolved).toLowerCase() : resolved;
}

export const originKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const mainNodeOriginRequest = z.strictObject({
  // The Server supplies a project path only when resolving potential Main Node calls.
  projectPath: z.string().min(1).max(4096).optional(),
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  requestId: z.uuid(),
  threadId: z.uuid(),
  turnId: z.uuid().optional(),
  callId: z.string().min(1).max(200).optional(),
  key: originKey.optional(),
  appendSessionId: z.uuid().optional(),
  managedWaitFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

export type MainNodeOriginRequest = z.infer<typeof mainNodeOriginRequest>;

export const mcpOriginAttestation = z.strictObject({ state: z.literal('attested') });

export const approvalPolicy = z.union([
  z.enum(['on-request', 'untrusted', 'never']),
  z.strictObject({
    granular: z.strictObject({
      sandbox_approval: z.boolean(),
      rules: z.boolean(),
      mcp_elicitations: z.boolean(),
      request_permissions: z.boolean().default(false),
      skill_approval: z.boolean().default(false),
    }),
  }),
]);
export const approvalsReviewer = z
  .enum(['user', 'auto_review', 'guardian_subagent'])
  .transform((value) => (value === 'guardian_subagent' ? 'auto_review' : value));

export const inheritedPermissions = z.strictObject({
  sandbox: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('dangerFullAccess') }),
    z.strictObject({ type: z.literal('readOnly'), networkAccess: z.boolean() }),
    z.strictObject({
      type: z.literal('workspaceWrite'),
      networkAccess: z.boolean(),
      excludeTmpdirEnvVar: z.boolean(),
      excludeSlashTmp: z.boolean(),
    }),
  ]),
  approvalPolicy,
  approvalsReviewer,
}) satisfies z.ZodType<InheritedPermissions>;

export const mainNodeOriginResult = z.discriminatedUnion('state', [
  z.strictObject({ state: z.enum(['other', 'unverified', 'unsupported']) }),
  z.strictObject({ state: z.literal('verified'), permissions: inheritedPermissions }),
]);

const networkRequirements = z.object({
  requirements: z.object({ network: z.unknown().optional() }).nullable(),
});

export function hasPortableNetworkRequirements(response: unknown) {
  const parsed = networkRequirements.safeParse(response);
  return parsed.success && parsed.data.requirements?.network == null;
}
