import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { approvalPolicy, approvalsReviewer, projectPathKey } from '../main-node-permissions.js';
import type { InheritedPermissions } from '../../src/approval-types.js';
import { completeRolloutLines } from './rollout-lines.js';
import { safeRolloutFile } from './rollouts.js';

const maxTailBytes = 8 * 1024 * 1024;
const maxLineBytes = 1024 * 1024;
const legacySandbox = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('danger-full-access') }),
  z.strictObject({ type: z.literal('read-only'), network_access: z.boolean().default(false) }),
  z.strictObject({
    type: z.literal('workspace-write'),
    network_access: z.boolean().default(false),
    writable_roots: z.array(z.string()).default([]),
    exclude_tmpdir_env_var: z.boolean().default(false),
    exclude_slash_tmp: z.boolean().default(false),
  }),
]);
const context = z.object({
  cwd: z.string().min(1),
  sandbox_policy: legacySandbox,
  approval_policy: approvalPolicy,
  approvals_reviewer: approvalsReviewer,
  permission_profile: z.union([
    z.strictObject({ type: z.literal('disabled') }),
    z.strictObject({
      type: z.literal('managed'),
      file_system: z.strictObject({ type: z.literal('restricted'), entries: z.array(z.unknown()) }),
      network: z.enum(['enabled', 'restricted']),
    }),
  ]),
  active_permission_profile: z.object({ id: z.string(), extends: z.string().nullish() }).nullish(),
  file_system_sandbox_policy: z.unknown().optional(),
  network_sandbox_policy: z.unknown().optional(),
});
const special = (kind: string) => ({ type: 'special', value: { kind } });
const absolute = (directory: string) => ({ type: 'path', path: directory });

function portablePermissions(value: unknown, project: string): InheritedPermissions | undefined {
  const parsed = context.safeParse(value);
  if (!parsed.success) return;
  const {
    sandbox_policy: legacy,
    permission_profile: profile,
    active_permission_profile: named,
    file_system_sandbox_policy: fileSystem,
    network_sandbox_policy: network,
    approval_policy,
    approvals_reviewer,
    cwd,
  } = parsed.data;
  if (
    network != null ||
    projectPathKey(cwd) !== projectPathKey(project) ||
    (named &&
      (named.extends || ![':read-only', ':workspace', ':danger-full-access'].includes(named.id)))
  )
    return;
  const approval = { approvalPolicy: approval_policy, approvalsReviewer: approvals_reviewer };
  if (legacy.type === 'danger-full-access') {
    if (profile.type === 'disabled' && fileSystem == null)
      return { ...approval, sandbox: { type: 'dangerFullAccess' } };
    return;
  }
  if (
    profile.type !== 'managed' ||
    (profile.network === 'enabled') !== legacy.network_access ||
    (fileSystem != null &&
      !isDeepStrictEqual(fileSystem, { kind: 'restricted', entries: profile.file_system.entries }))
  )
    return;

  // Codex's built-in rules protect these paths inside a writable project. Compare
  // the effective filesystem, since the legacy sandbox projection omits custom rules.
  type Rule = {
    path: ReturnType<typeof special> | ReturnType<typeof absolute>;
    access: string;
    missing_path_behavior?: string;
  };
  const required: Rule[] = [{ path: special('root'), access: 'read' }];
  let sandbox: InheritedPermissions['sandbox'] = {
    type: 'readOnly',
    networkAccess: legacy.network_access,
  };
  if (legacy.type === 'workspace-write') {
    if (legacy.writable_roots.some((root) => projectPathKey(root) !== projectPathKey(cwd))) return;
    required.push({ path: absolute(cwd), access: 'write' });
    if (!legacy.exclude_slash_tmp) required.push({ path: special('slash_tmp'), access: 'write' });
    if (!legacy.exclude_tmpdir_env_var) required.push({ path: special('tmpdir'), access: 'write' });
    for (const name of ['.git', '.agents', '.codex', '.aws'])
      required.push({
        path: absolute(path.join(cwd, name)),
        access: 'read',
        missing_path_behavior: 'skip',
      });
    sandbox = {
      type: 'workspaceWrite',
      networkAccess: legacy.network_access,
      excludeTmpdirEnvVar: legacy.exclude_tmpdir_env_var,
      excludeSlashTmp: legacy.exclude_slash_tmp,
    };
  }

  const pathRule = z.object({ path: z.object({ type: z.literal('path'), path: z.string() }) });
  const entries = profile.file_system.entries.map((entry) => {
    const rule = pathRule.safeParse(entry);
    return rule.success
      ? {
          ...(entry as object),
          path: { ...rule.data.path, path: projectPathKey(rule.data.path.path) },
        }
      : entry;
  });
  const match = (rule: Rule, entry: unknown) =>
    isDeepStrictEqual(entry, {
      ...rule,
      path:
        rule.path.type === 'path' && 'path' in rule.path
          ? absolute(projectPathKey(rule.path.path))
          : rule.path,
    });
  if (required.some((rule) => !entries.some((entry) => match(rule, entry)))) return;
  if (entries.some((entry) => !required.some((rule) => match(rule, entry)))) return;
  return { ...approval, sandbox };
}

export async function readTurnPermissions(
  home: string,
  file: string,
  threadId: string,
  turnId: string,
  project: string,
  signal: AbortSignal,
): Promise<InheritedPermissions | 'unverified' | 'unsupported'> {
  if (!file.endsWith('-' + threadId + '.jsonl')) return 'unverified';
  const safe = safeRolloutFile(home, file);
  if (!safe) return 'unverified';
  let snapshot: unknown;
  const { size } = await stat(safe);
  const start = Math.max(0, size - maxTailBytes);
  for await (const { line, offset } of completeRolloutLines(
    safe,
    start,
    size,
    maxLineBytes,
    signal,
  )) {
    if ((start && offset === start) || !line.includes('"turn_context"')) continue;
    try {
      const record = JSON.parse(line);
      if (record.type === 'turn_context' && record.payload?.turn_id === turnId)
        snapshot = record.payload;
    } catch {
      // Only complete records for the requested turn provide permissions.
    }
  }
  if (!snapshot) return 'unverified';
  return portablePermissions(snapshot, project) ?? 'unsupported';
}
