import type { McpServer, ToolAnnotations, ToolCallback } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  sessionProcessSelection,
  workspaceProcessSelection,
} from '../http/session-process-routes.js';
import { terminalInput, terminalSize } from '../http/terminal-routes.js';
import { imagePreviewQuery } from '../image-previews.js';
import {
  projectId,
  requestId,
  sessionId,
  workspaceId,
  type McpWorkspaceError,
} from './protocol.js';
import { readOnly, toolError, toolResult, write } from './results.js';
import type { createMcpWorkspace } from './workspace.js';

const scoped = { workspaceId };
const session = { workspaceId, sessionId };
const page = {
  before: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(200).optional(),
};
const chunk = {
  offset: z
    .int()
    .nonnegative()
    .max(100 * 1024 * 1024)
    .default(0),
  length: z
    .int()
    .min(1)
    .max(96 * 1024)
    .default(48 * 1024),
};
const assetId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const linkedFile = { itemId: assetId, linkId: z.hash('sha256') };
const gitScope = z.enum(['all', 'staged', 'unstaged']).optional();
const target = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('project'), projectId }),
  z.strictObject({ type: z.literal('session'), sessionId }),
]);
const urlForSession = (id: string) => '/api/sessions/' + id;
const urlForTarget = (value: z.infer<typeof target>) =>
  value.type === 'project'
    ? '/api/control/projects/' + value.projectId
    : urlForSession(value.sessionId);

function withQuery(route: string, fields: Record<string, string | number | boolean | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(fields))
    if (value !== undefined) query.set(key, String(value));
  return query.size ? route + '?' + query : route;
}

const apiOutput = z.strictObject({ workspaceId, status: z.int(), data: z.unknown() });
const chunkOutput = z.strictObject({
  workspaceId,
  offset: z.int(),
  nextOffset: z.int().nullable(),
  mimeType: z.string(),
  disposition: z.string().optional(),
  contentBase64: z.string(),
});
const mutation = { readOnlyHint: false, idempotentHint: false };

export function registerWorkspaceTools(
  server: McpServer,
  workspace: ReturnType<typeof createMcpWorkspace>,
  credentialId: string,
  signal: AbortSignal,
) {
  const get = (id: string, url: string) => workspace.json(id, credentialId, signal, 'GET', url);
  const post = (id: string, url: string, body: object, requestId?: string) =>
    workspace.json(id, credentialId, signal, 'POST', url, body, requestId);
  const remove = (id: string, url: string) =>
    workspace.json(id, credentialId, signal, 'DELETE', url);
  const download = (id: string, url: string, offset: number, length: number) =>
    workspace.binary(id, credentialId, signal, url, offset, length);

  function register<S extends z.ZodType<{ workspaceId: string }>>(
    name: string,
    description: string,
    inputSchema: S,
    annotations: ToolAnnotations,
    run: (input: z.output<S>) => Promise<Record<string, unknown> | McpWorkspaceError>,
    outputSchema: typeof apiOutput | typeof chunkOutput = apiOutput,
  ) {
    const callback = async (input: z.output<S>) => {
      const result = await run(input);
      if (result.operation === 'error')
        return toolError(String(result.code), String(result.message));
      return toolResult({ workspaceId: input.workspaceId, ...result });
    };
    server.registerTool(
      'codex_monitor_' + name,
      { description, inputSchema, annotations, outputSchema },
      callback as ToolCallback<S>,
    );
  }

  server.registerTool(
    'codex_monitor_get_workspaces_status',
    {
      description:
        'Read workspace resources, platform, connection and update status, and attachment capability.',
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({ workspaces: z.array(z.looseObject({ workspaceId })) }),
      annotations: readOnly,
    },
    () => toolResult({ workspaces: workspace.workspaceInfo() }),
  );
  register(
    'get_workspace_overview',
    'Read session counts, project aggregates and data source status.',
    z.strictObject(scoped),
    readOnly,
    ({ workspaceId }) => get(workspaceId, '/api/overview'),
  );
  register(
    'get_attention',
    'Read the task dashboard snapshot including pending approvals, questions and receipts.',
    z.strictObject(scoped),
    readOnly,
    ({ workspaceId }) => get(workspaceId, '/api/sessions/attention'),
  );
  register(
    'get_control_options',
    'Read registered projects, working directories and available creation channels.',
    z.strictObject(scoped),
    readOnly,
    ({ workspaceId }) => get(workspaceId, '/api/control'),
  );
  register(
    'list_models',
    'List models and reasoning efforts available on the workspace Client.',
    z.strictObject(scoped),
    readOnly,
    ({ workspaceId }) => get(workspaceId, '/api/control/models'),
  );

  register(
    'read_session_timeline',
    'Read session metadata and a page of timeline events. Pass data.before for an older page.',
    z.strictObject({ ...session, ...page }),
    readOnly,
    ({ workspaceId, sessionId, limit = 10, before }) =>
      get(workspaceId, withQuery(urlForSession(sessionId), { limit, before })),
  );
  register(
    'read_session_outline',
    'Read the conversation outline for a session.',
    z.strictObject(session),
    readOnly,
    ({ workspaceId, sessionId }) => get(workspaceId, urlForSession(sessionId) + '/outline'),
  );
  register(
    'read_computer_use',
    'Read recorded Computer Use actions and screenshot references.',
    z.strictObject({ ...session, ...page }),
    readOnly,
    ({ workspaceId, sessionId, limit = 10, before }) =>
      get(workspaceId, withQuery(urlForSession(sessionId) + '/computer-use', { limit, before })),
  );
  register(
    'export_session',
    'Read a byte range of the exported Markdown transcript. Continue at nextOffset.',
    z.strictObject({ ...session, ...chunk }),
    readOnly,
    ({ workspaceId, sessionId, offset, length }) =>
      download(workspaceId, urlForSession(sessionId) + '/export', offset, length),
    chunkOutput,
  );
  register(
    'read_session_image',
    'Read a byte range of an image from the timeline or a Computer Use screenshot.',
    z
      .strictObject({
        ...session,
        ...chunk,
        ...imagePreviewQuery,
        itemId: assetId,
        index: z.int().min(0).max(10000).optional(),
        source: z.enum(['timeline', 'computer-use']).default('timeline'),
      })
      .refine(({ source, index }) => source !== 'computer-use' || index !== undefined),
    readOnly,
    ({ workspaceId, sessionId, itemId, index, source, offset, length, ...preview }) => {
      const base = urlForSession(sessionId);
      const url =
        source === 'timeline'
          ? withQuery(base + '/images/' + itemId, { ...preview, index })
          : withQuery(base + '/computer-use/' + itemId + '/images/' + index, preview);
      return download(workspaceId, url, offset, length);
    },
    chunkOutput,
  );
  register(
    'preview_session_file',
    'Read the safe preview or metadata of a file referenced in the timeline.',
    z.strictObject({ ...session, ...linkedFile }),
    readOnly,
    ({ workspaceId, sessionId, itemId, linkId }) =>
      get(workspaceId, urlForSession(sessionId) + '/file-preview/' + itemId + '/' + linkId),
  );
  register(
    'download_session_file',
    'Read file bytes from a timeline reference. Continue at nextOffset.',
    z.strictObject({
      ...session,
      ...linkedFile,
      ...chunk,
      ...imagePreviewQuery,
      view: z.enum(['download', 'image']).default('download'),
    }),
    readOnly,
    ({ workspaceId, sessionId, itemId, linkId, offset, length, ...query }) =>
      download(
        workspaceId,
        withQuery(urlForSession(sessionId) + '/file-preview/' + itemId + '/' + linkId, query),
        offset,
        length,
      ),
    chunkOutput,
  );

  register(
    'get_session_control',
    'Inspect the session owner, active turn, compaction and ability to send messages.',
    z.strictObject(session),
    readOnly,
    ({ workspaceId, sessionId }) => get(workspaceId, urlForSession(sessionId) + '/control'),
  );
  register(
    'get_session_goal',
    'Read the current session goal.',
    z.strictObject(session),
    readOnly,
    ({ workspaceId, sessionId }) => get(workspaceId, urlForSession(sessionId) + '/goal'),
  );
  register(
    'run_session_command',
    'Interrupt a specific active turn, compact context or manage a session goal. Use the same requestId for a retry.',
    z.strictObject({
      ...session,
      requestId,
      command: z.enum([
        'compact',
        'interrupt',
        'help',
        'goal.get',
        'goal.set',
        'goal.pause',
        'goal.resume',
        'goal.clear',
      ]),
      prompt: z.string().trim().max(4000).optional(),
      turnId: z.string().trim().min(1).max(150).optional(),
    }),
    write,
    ({ workspaceId, sessionId, ...input }) =>
      post(workspaceId, urlForSession(sessionId) + '/commands', input, input.requestId),
  );
  register(
    'manage_request',
    'Cancel a queued message or retry saving a goal after its session was created.',
    z.strictObject({ workspaceId, requestId, action: z.enum(['cancel', 'retry_goal']) }),
    write,
    ({ workspaceId, requestId, action }) =>
      post(
        workspaceId,
        '/api/control/requests/' + requestId + (action === 'cancel' ? '/cancel' : '/goal'),
        {},
      ),
  );
  register(
    'read_approvals',
    'List pending approvals, or read one approval by ID.',
    z.strictObject({ ...session, approvalId: z.uuid().optional() }),
    readOnly,
    ({ workspaceId, sessionId, approvalId }) =>
      get(
        workspaceId,
        urlForSession(sessionId) + '/approvals' + (approvalId ? '/' + approvalId : ''),
      ),
  );
  register(
    'answer_approval',
    'Accept or decline an observed approval for this session.',
    z.strictObject({ ...session, approvalId: z.uuid(), decision: z.enum(['accept', 'decline']) }),
    write,
    ({ workspaceId, sessionId, approvalId, decision }) =>
      post(workspaceId, urlForSession(sessionId) + '/approvals/' + approvalId, { decision }),
  );

  register(
    'list_project_files',
    'List a directory or search for file names in a registered project or session directory.',
    z.strictObject({
      workspaceId,
      target,
      path: z.string().max(4096).optional(),
      search: z.string().max(200).optional(),
    }),
    readOnly,
    ({ workspaceId, target, ...query }) =>
      get(workspaceId, withQuery(urlForTarget(target) + '/files', query)),
  );
  register(
    'read_attachment',
    'Read a byte range of an attachment owned by this MCP account.',
    z.strictObject({ workspaceId, attachmentId: z.uuid(), ...chunk, ...imagePreviewQuery }),
    readOnly,
    ({ workspaceId, attachmentId, offset, length, ...preview }) =>
      download(workspaceId, withQuery('/api/uploads/' + attachmentId, preview), offset, length),
    chunkOutput,
  );
  register(
    'remove_attachment',
    'Remove an attachment that has not been submitted with a message.',
    z.strictObject({ workspaceId, attachmentId: z.uuid() }),
    write,
    ({ workspaceId, attachmentId }) => remove(workspaceId, '/api/uploads/' + attachmentId),
  );

  register(
    'read_git',
    'Read changed files or a diff for one file in the session project.',
    z.strictObject({ ...session, scope: gitScope, path: z.string().max(4096).optional() }),
    readOnly,
    ({ workspaceId, sessionId, scope, path }) =>
      get(
        workspaceId,
        withQuery(urlForSession(sessionId) + (path === undefined ? '/git' : '/git/diff'), {
          scope,
          path,
        }),
      ),
  );
  register(
    'list_git_branches',
    'List branches in a registered project or session directory.',
    z.strictObject({ workspaceId, target }),
    readOnly,
    ({ workspaceId, target }) => get(workspaceId, urlForTarget(target) + '/git/branches'),
  );
  register(
    'switch_git_branch',
    'Switch the registered project or session repository to an existing branch.',
    z.strictObject({ workspaceId, target, branch: z.string().min(1).max(240) }),
    mutation,
    ({ workspaceId, target, branch }) =>
      post(workspaceId, urlForTarget(target) + '/git/branch', { branch }),
  );

  const processRoute = (id?: string) =>
    id ? urlForSession(id) + '/processes' : '/api/sessions/process-cleanup';
  register(
    'preview_process_cleanup',
    'Preview residual processes for one ended session or the workspace.',
    z.strictObject({ workspaceId, sessionId: sessionId.optional() }),
    readOnly,
    ({ workspaceId, sessionId }) => get(workspaceId, processRoute(sessionId)),
  );
  register(
    'clean_session_processes',
    'Stop explicitly selected processes from a current session cleanup preview.',
    z.strictObject({ ...session, selection: sessionProcessSelection }),
    mutation,
    ({ workspaceId, sessionId, selection }) =>
      post(workspaceId, processRoute(sessionId), selection),
  );
  register(
    'clean_workspace_processes',
    'Stop explicitly selected processes from a current workspace cleanup preview.',
    z.strictObject({ workspaceId, selection: workspaceProcessSelection }),
    mutation,
    ({ workspaceId, selection }) => post(workspaceId, processRoute(), selection),
  );

  const terminal = { ...session, terminalId: z.uuid() };
  const terminalRoute = (sessionId: string, terminalId: string) =>
    urlForSession(sessionId) + '/terminal/' + terminalId;
  register(
    'open_terminal',
    'Open a device-owned project terminal. Reuse terminalId if the open result is lost.',
    z.strictObject({ ...terminal, ...terminalSize.shape }),
    { ...write, destructiveHint: false },
    ({ workspaceId, sessionId, terminalId, ...size }) =>
      post(workspaceId, urlForSession(sessionId) + '/terminal', { id: terminalId, ...size }),
  );
  register(
    'read_terminal',
    'Read project terminal output after a cursor. Use data.next for the next read.',
    z.strictObject({ ...terminal, after: z.int().nonnegative().default(0) }),
    readOnly,
    ({ workspaceId, sessionId, terminalId, after }) =>
      get(workspaceId, withQuery(terminalRoute(sessionId, terminalId), { after })),
  );
  register(
    'write_terminal',
    'Write keyboard input to this device-owned project terminal. Input is not idempotent.',
    z.strictObject({ ...terminal, ...terminalInput.shape }),
    mutation,
    ({ workspaceId, sessionId, terminalId, data }) =>
      post(workspaceId, terminalRoute(sessionId, terminalId) + '/input', { data }),
  );
  register(
    'resize_terminal',
    'Resize this device-owned project terminal.',
    z.strictObject({ ...terminal, ...terminalSize.shape }),
    write,
    ({ workspaceId, sessionId, terminalId, ...size }) =>
      post(workspaceId, terminalRoute(sessionId, terminalId) + '/resize', size),
  );
  register(
    'close_terminal',
    'Close this device-owned project terminal.',
    z.strictObject(terminal),
    write,
    ({ workspaceId, sessionId, terminalId }) =>
      remove(workspaceId, terminalRoute(sessionId, terminalId)),
  );

  register(
    'get_usage',
    'Read Codex usage, costs, groups and paged request logs for the workspace. Set refresh to scan again.',
    z.strictObject({
      workspaceId,
      from: z.int().nonnegative().optional(),
      to: z.int().nonnegative().optional(),
      model: z.string().max(150).optional(),
      sessionId: sessionId.optional(),
      project: z.string().max(1000).optional(),
      subagents: z.boolean().optional(),
      timezoneOffset: z.int().min(-840).max(840).optional(),
      offset: z.int().min(0).max(10000000).optional(),
      limit: z.int().min(1).max(100).optional(),
      refresh: z.boolean().optional(),
    }),
    readOnly,
    ({ workspaceId, sessionId, ...query }) =>
      get(workspaceId, withQuery('/api/usage', { ...query, session: sessionId })),
  );
}
