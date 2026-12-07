import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

export interface SshProxyConfig {
  host: string;
  user?: string;
  port?: number;
  socksPort: number;
  identityFile?: string;
  password?: string;
}

export interface ClientConnectionConfig {
  serverUrl: string;
  workspaceId: string;
  key: string;
  sshProxy?: SshProxyConfig;
}

function sshPort(value: string | undefined, name: string) {
  if (!value) return undefined;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535)
    throw new Error(`${name} must be an integer from 1 to 65535`);
  return port;
}

function sshProxyFromEnv(env: NodeJS.ProcessEnv): SshProxyConfig | undefined {
  const configuredHost = env.MONITOR_SSH_HOST;
  const user = env.MONITOR_SSH_USER || undefined;
  const port = sshPort(env.MONITOR_SSH_PORT, '--ssh-port (MONITOR_SSH_PORT)');
  const socksPort = sshPort(
    env.MONITOR_SSH_SOCKS_PORT,
    '--ssh-socks-port (MONITOR_SSH_SOCKS_PORT)',
  );
  const identityFile = env.MONITOR_SSH_IDENTITY_FILE || undefined;
  const password = env.MONITOR_SSH_PASSWORD;
  if (!configuredHost) {
    if (user || port || socksPort || identityFile || password !== undefined)
      throw new Error('SSH options require --ssh-host (MONITOR_SSH_HOST)');
    return undefined;
  }
  const host = configuredHost.replace(/^\[(.*)\]$/, '$1');
  // OpenSSH can substitute the host and login into shell commands in the user's SSH config.
  if (isIP(host) !== 6 && !/^\w[\w.-]*$/.test(host))
    throw new Error('--ssh-host (MONITOR_SSH_HOST) must be a hostname, IP address or SSH alias');
  if (user && !/^\w[\w.@-]*$/.test(user))
    throw new Error('--ssh-user (MONITOR_SSH_USER) must be an SSH login name');
  if (identityFile?.includes('\0'))
    throw new Error('--ssh-identity-file (MONITOR_SSH_IDENTITY_FILE) must be a file path');
  // OpenSSH reads a single line into its 1024-byte askpass buffer.
  if (
    password !== undefined &&
    (!password || /[\0\r\n]/.test(password) || Buffer.byteLength(password) > 1023)
  )
    throw new Error('--ssh-password (MONITOR_SSH_PASSWORD) requires 1–1023 bytes on one line');
  return {
    host,
    user,
    port,
    socksPort: socksPort ?? 1080,
    identityFile,
    ...(password !== undefined && { password }),
  };
}

/** Validate before creating local databases or starting the desktop watchdog. */
export function clientConnectionUrl({ serverUrl, workspaceId, key }: ClientConnectionConfig) {
  if (!serverUrl) throw new Error('Client requires --server-url (MONITOR_SERVER_URL)');
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    throw new Error('--server-url (MONITOR_SERVER_URL) must be an http(s) or ws(s) origin');
  }
  if (
    !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['', '/'].includes(url.pathname)
  )
    throw new Error('--server-url (MONITOR_SERVER_URL) must be an http(s) or ws(s) origin');
  if (
    !/^(?:local|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(workspaceId)
  )
    throw new Error('Client requires a valid --workspace-id (MONITOR_WORKSPACE_ID)');
  if (!/^[A-Za-z0-9_-]{43}$/.test(key))
    throw new Error('Client requires a 43-character base64url --client-key (MONITOR_CLIENT_KEY)');
  url.protocol = ['https:', 'wss:'].includes(url.protocol) ? 'wss:' : 'ws:';
  url.pathname = '/api/clients/connect';
  url.searchParams.set('workspace', workspaceId);
  return url;
}

export function clientConnectionFromEnv(env: NodeJS.ProcessEnv): ClientConnectionConfig {
  let key = env.MONITOR_CLIENT_KEY || '';
  if (env.MONITOR_CLIENT_KEY_FILE) {
    try {
      key = readFileSync(env.MONITOR_CLIENT_KEY_FILE, 'utf8').trim();
    } catch {
      throw new Error('Cannot read --client-key-file (MONITOR_CLIENT_KEY_FILE)');
    }
  }
  const connection = {
    serverUrl: env.MONITOR_SERVER_URL || '',
    workspaceId: env.MONITOR_WORKSPACE_ID || '',
    key,
  };
  clientConnectionUrl(connection);
  const sshProxy = sshProxyFromEnv(env);
  return sshProxy ? { ...connection, sshProxy } : connection;
}
