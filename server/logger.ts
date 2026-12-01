import { format } from 'node:util';

const utcPlusEightMs = 8 * 60 * 60 * 1000;

function write(level: 'log' | 'warn' | 'error', args: unknown[]) {
  const time = new Date(Date.now() + utcPlusEightMs).toISOString().slice(0, -1);
  const prefix = `[${time}+08:00] `;
  const message = format(...args).replace(/^(?=[^\r\n])/gm, prefix);
  console[level](message);
}

export const logger = {
  log: (...args: unknown[]) => write('log', args),
  warn: (...args: unknown[]) => write('warn', args),
  error: (...args: unknown[]) => write('error', args),
};
