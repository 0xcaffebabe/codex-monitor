import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ControlError } from './control-error.js';
import { inheritedPermissions, projectPathKey } from './main-node-permissions.js';
import type { InheritedPermissions } from '../src/approval-types.js';

export const inheritedPermissionLocation = z.strictObject({
  cwd: z.string().min(1),
  permissions: inheritedPermissions,
});

export function inheritedThreadSettings(
  { sandbox, approvalPolicy, approvalsReviewer }: InheritedPermissions,
  cwd: string,
): Pick<InheritedPermissions, 'approvalPolicy' | 'approvalsReviewer'> & {
  sandbox?: 'danger-full-access' | 'workspace-write' | 'read-only';
  permissions?: string;
  runtimeWorkspaceRoots?: string[];
  config?: Record<string, unknown>;
} {
  const approval = { approvalPolicy, approvalsReviewer };
  if (sandbox.type === 'dangerFullAccess') return { ...approval, sandbox: 'danger-full-access' };
  if (sandbox.type === 'workspaceWrite') {
    return {
      ...approval,
      sandbox: 'workspace-write',
      runtimeWorkspaceRoots: [cwd],
      config: {
        'sandbox_workspace_write.writable_roots': [],
        'sandbox_workspace_write.network_access': sandbox.networkAccess,
        'sandbox_workspace_write.exclude_tmpdir_env_var': sandbox.excludeTmpdirEnvVar,
        'sandbox_workspace_write.exclude_slash_tmp': sandbox.excludeSlashTmp,
      },
    };
  }
  if (!sandbox.networkAccess) return { ...approval, sandbox: 'read-only' };
  // The legacy thread sandbox enum cannot express read-only filesystem with networking.
  const profile = 'monitor-read-network-' + randomUUID();
  return {
    ...approval,
    permissions: profile,
    config: {
      ['permissions.' + profile + '.filesystem']: { ':root': 'read' },
      ['permissions.' + profile + '.network.enabled']: true,
    },
  };
}

const effectiveThread = z.object({
  sandbox: z.unknown(),
  approvalPolicy: inheritedPermissions.shape.approvalPolicy,
  approvalsReviewer: inheritedPermissions.shape.approvalsReviewer,
  cwd: z.string().min(1),
  runtimeWorkspaceRoots: z.array(z.string()).optional(),
  activePermissionProfile: z.object({ id: z.string() }).nullish(),
});

export function verifyInheritedThread(
  result: unknown,
  cwd: string,
  permissions: InheritedPermissions,
  profile: string | undefined,
) {
  const actual = effectiveThread.safeParse(result);
  const { sandbox, approvalPolicy, approvalsReviewer } = permissions;
  const expectedSandbox =
    sandbox.type === 'workspaceWrite' ? { ...sandbox, writableRoots: [] } : sandbox;
  if (
    !actual.success ||
    !isDeepStrictEqual(actual.data.sandbox, expectedSandbox) ||
    !isDeepStrictEqual(actual.data.approvalPolicy, approvalPolicy) ||
    actual.data.approvalsReviewer !== approvalsReviewer ||
    projectPathKey(actual.data.cwd) !== projectPathKey(cwd) ||
    actual.data.activePermissionProfile?.id !== profile ||
    (sandbox.type === 'workspaceWrite' &&
      (actual.data.runtimeWorkspaceRoots?.length !== 1 ||
        projectPathKey(actual.data.runtimeWorkspaceRoots[0]!) !== projectPathKey(cwd)))
  ) {
    throw new ControlError(
      '目标 Codex 未确认等价的沙箱、网络或审批设置。请检查目标的强制权限要求和 Codex CLI 版本，首轮消息未发送。',
      false,
      409,
    );
  }
}
