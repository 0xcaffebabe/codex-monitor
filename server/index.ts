import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createMonitorServer } from './server-app.js';
import { MonitorClient } from './client/connection.js';
import { startupFromArgs, startupHelp } from './cli.js';
import { requestGuard } from './http/security.js';
import { PROTOCOL_VERSION } from './transport/protocol.js';
import { buildDependencies } from './build-info.js';
import { ClientUpdateChannel } from './client/update-channel.js';
import { superviseClient } from './client/update-supervisor.js';
import { serverMaintenance } from './maintenance/routes.js';
import { logger } from './logger.js';

const startup = (() => {
  try {
    return startupFromArgs(process.argv.slice(2));
  } catch (error) {
    logger.error(`Startup failed: ${(error as Error).message}`);
    process.exit(1);
  }
})();
if (startup.help) {
  console.log(startupHelp);
  process.exit(0);
}
if (startup.checkConfig) {
  console.log(`Configuration valid (${startup.config.mode}).`);
  process.exit(0);
}
// Native RPCs and desktop helpers also consume the effective environment.
delete process.env.MONITOR_SSH_PASSWORD;
Object.assign(process.env, startup.env);
if (!startup.env.MONITOR_CLIENT_KEY_FILE) delete process.env.MONITOR_CLIENT_KEY_FILE;
if (!startup.env.MONITOR_CLIENT_KEY) delete process.env.MONITOR_CLIENT_KEY;
const config = startup.config;
const root = process.cwd();
const entry = fileURLToPath(import.meta.url);
const supervised =
  config.mode === 'client' && !!process.send && process.env.MONITOR_CLIENT_WORKER === '1';
const updatesAvailable =
  config.mode === 'client' &&
  buildDependencies &&
  path.relative(root, entry) === path.join('dist', 'server.mjs') &&
  existsSync(path.join(root, '.git'));
// The Windows background launcher terminates the parent process. IPC disconnect
// lets its worker close OpenSSH even when the client runs outside a Git checkout.
const superviseSsh = process.platform === 'win32' && startup.client?.sshProxy;
if (!supervised && (updatesAvailable || superviseSsh)) {
  await superviseClient(root, entry, startup.client?.sshProxy?.password);
} else {
  await run();
}

async function run() {
  let client: MonitorClient | undefined;
  let service: ReturnType<typeof createMonitorServer> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let shutdown: Promise<void> | undefined;
  if (config.mode === 'client') {
    client = await MonitorClient.start({
      config,
      ...startup.client!,
      updates: supervised && updatesAvailable ? new ClientUpdateChannel() : undefined,
      onStatus: (status, reason) => logger.log(`Client ${status}${reason ? ': ' + reason : ''}`),
    });
    logger.log(`Codex Monitor client: ${config.codexHome}`);
    logger.log(
      `  Server: ${startup.client!.serverUrl}\n  Workspace: ${startup.client!.workspaceId}\n  Protocol: ${PROTOCOL_VERSION}\n  Data: ${config.dataDir}`,
    );
  } else {
    service = createMonitorServer(config, { maintenance: serverMaintenance(config, entry) });
    const cert = process.env.MONITOR_TLS_CERT,
      key = process.env.MONITOR_TLS_KEY;
    if (config.secure && (!cert || !key))
      throw new Error('HTTPS requires MONITOR_TLS_CERT and MONITOR_TLS_KEY');
    server = config.secure
      ? createHttpsServer({ cert: readFileSync(cert!), key: readFileSync(key!) }, service.app)
      : createServer(service.app);
    service.gateway.attach(server, requestGuard(config));
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(config.port, config.host, resolve);
    });
    const scheme = config.secure ? 'https' : 'http';
    logger.log(
      `\n  Codex Monitor (${config.mode || 'standalone'})\n  Local: ${scheme}://localhost:${config.port}\n  Protocol: ${PROTOCOL_VERSION}\n  Data: ${config.dataDir}`,
    );
    for (const x of Object.values(os.networkInterfaces()).flat())
      if (x?.family === 'IPv4' && !x.internal)
        logger.log(`  LAN: ${scheme}://${x.address}:${config.port}`);
    if (service.auth.setupKey)
      logger.log(
        `\n  First setup (private): ${scheme}://localhost:${config.port}/#setup=${service.auth.setupKey}\n`,
      );
    if (config.mode !== 'server') {
      const keyFile = path.join(config.dataDir, 'local-client-key');
      let key = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '';
      if (!service.gateway.store.get('local'))
        key = service.gateway.store.create('本机工作空间', 'local').key;
      else if (service.gateway.store.key('local') !== key)
        key = service.gateway.store.key('local')!;
      writeFileSync(keyFile, key, { mode: 0o600 });
      const connectHost = ['0.0.0.0', '::'].includes(config.host) ? 'localhost' : config.host;
      client = await MonitorClient.start({
        config,
        serverUrl: `${scheme}://${connectHost}:${config.port}`,
        workspaceId: 'local',
        key,
        services: { store: service.auth },
        onStatus: (status, reason) =>
          logger.log(`Local client ${status}${reason ? ': ' + reason : ''}`),
      });
    }
  }
  function stop() {
    return (shutdown ??= close());
  }
  async function close() {
    const deadline = setTimeout(() => process.exit(0), 5000);
    deadline.unref();
    await client?.close();
    await service?.close();
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    clearTimeout(deadline);
  }
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  if (supervised) {
    const stopWorker = () => void stop().finally(() => process.exit(0));
    process.on('message', (message: { type?: string }) => {
      if (message?.type === 'stop') stopWorker();
    });
    process.on('disconnect', stopWorker);
    if (process.connected) process.send?.({ type: 'started' }, () => {});
    else stopWorker();
  }
}
