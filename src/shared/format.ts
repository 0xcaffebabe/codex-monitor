import type { ReasoningEffort } from '../types';

const effortLabels: Record<ReasoningEffort, string> = {
  none: '不思考',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '更高',
  max: '最高',
  ultra: '极高',
};

export const reasoningEffortLabel = (effort: string) =>
  Object.hasOwn(effortLabels, effort) ? effortLabels[effort as ReasoningEffort] : effort;

export const cx = (...values: (string | false | undefined)[]) => values.filter(Boolean).join(' ');
export const number = (n: number) =>
  new Intl.NumberFormat('zh-CN', {
    notation: n >= 100000 ? 'compact' : 'standard',
    maximumFractionDigits: 1,
  }).format(n);
export const time = (n: number) =>
  new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(
    n || Date.now(),
  );
export const timeWithSeconds = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
}).format;
export const date = (n: number) =>
  new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(n || Date.now());
export function relative(
  n: number,
  { now = Date.now(), seconds = false }: { now?: number; seconds?: boolean } = {},
) {
  const delta = Math.max(0, now - n);
  if (seconds && delta >= 1000 && delta < 60000) return `${Math.floor(delta / 1000)} 秒前`;
  return delta < 60000
    ? '刚刚'
    : delta < 3600000
      ? `${Math.floor(delta / 60000)} 分钟前`
      : delta < 86400000
        ? `${Math.floor(delta / 3600000)} 小时前`
        : date(n);
}
