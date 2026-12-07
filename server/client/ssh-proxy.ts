import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { SocksProxyAgent } from 'socks-proxy-agent';
import type { SshProxyConfig } from './config.js';

export class SshProxy {
  private tunnel?: ReturnType<SshProxy['startTunnel']>;
  private stopped = false;

  constructor(private readonly config: SshProxyConfig) {}

  async connect() {
    if (this.stopped) throw new Error('SSH proxy is closed');
    return (this.tunnel ??= this.startTunnel()).ready;
  }

  async close() {
    this.stopped = true;
    await this.tunnel?.stop();
  }

  private startTunnel() {
    const { host, user, port, socksPort, identityFile, password } = this.config;
    const listen = `127.0.0.1:${socksPort}`;
    const agent = new SocksProxyAgent(`socks5h://${listen}`);
    const askpassOwner =
      password === undefined
        ? undefined
        : path.join(tmpdir(), `codex-monitor-askpass-${randomUUID()}`);
    const args = [
      '-N',
      '-D',
      listen,
      '-o',
      askpassOwner ? 'BatchMode=no' : 'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ClearAllForwardings=no',
      '-o',
      'ControlPath=none',
      '-o',
      'IgnoreUnknown=ForkAfterAuthentication',
      '-o',
      'ForkAfterAuthentication=no',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'LogLevel=DEBUG1',
    ];
    if (askpassOwner)
      args.push(
        '-o',
        'PasswordAuthentication=yes',
        '-o',
        'PreferredAuthentications=password',
        '-o',
        'NumberOfPasswordPrompts=1',
      );
    if (port !== undefined) args.push('-p', String(port));
    if (user) args.push('-l', user);
    if (identityFile) args.push('-i', identityFile);
    const child = spawn('ssh', [...args, '--', host], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: askpassOwner
        ? {
            ...process.env,
            SSH_ASKPASS: process.execPath,
            SSH_ASKPASS_REQUIRE: 'force',
            SSH_ASKPASS_PROMPT: undefined,
            NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${new URL('./ssh-askpass.mjs', import.meta.url).href}`,
            MONITOR_SSH_ASKPASS_OWNER: askpassOwner,
            MONITOR_SSH_ASKPASS_VALUE: password,
          }
        : undefined,
    });

    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    function stop() {
      if (child.pid && child.exitCode === null && child.signalCode === null && !killTimer) {
        child.kill();
        killTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
      }
      return closed;
    }

    function clearAskpass() {
      if (!askpassOwner) return;
      try {
        rmSync(askpassOwner, { force: true });
      } catch {
        // The temporary file holds only the SSH process ID.
      }
    }

    const ready = new Promise<SocksProxyAgent>((resolve, reject) => {
      let diagnostic = '';
      let failure = '';
      if (askpassOwner && child.pid) {
        try {
          writeFileSync(askpassOwner, String(child.pid), { flag: 'wx', mode: 0o600 });
        } catch {
          failure = 'cannot prepare the SSH password prompt';
          void stop();
        }
      }
      const startupTimer = setTimeout(() => {
        failure = 'startup timed out';
        void stop();
      }, 20000);
      createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', (line) => {
        // OpenSSH enters its client loop after setting up local forwards. Probing the port
        // alone could mistake an existing listener for the forwarding owned by this process.
        if (line === 'debug1: Entering interactive session.' && !killTimer) {
          clearTimeout(startupTimer);
          clearAskpass();
          resolve(agent);
        } else if (!/^debug[123]: /.test(line)) {
          const safeLine = password ? line.replaceAll(password, '[redacted]') : line;
          diagnostic = `${diagnostic} ${safeLine.trim()}`.trim().slice(-400);
        }
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        failure ||= error.code === 'ENOENT' ? 'OpenSSH (ssh) was not found on PATH' : error.message;
      });
      child.once('close', (code, signal) => {
        clearTimeout(startupTimer);
        clearTimeout(killTimer);
        clearAskpass();
        this.tunnel = undefined;
        agent.destroy();
        const reason = failure || `ssh exited (${code ?? signal})`;
        reject(new Error(`SSH proxy ${listen}: ${reason}${diagnostic ? `: ${diagnostic}` : ''}`));
      });
    });
    return { ready, stop };
  }
}
