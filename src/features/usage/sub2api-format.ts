import type { Sub2ApiCallRecord, Sub2ApiSnapshotStatus } from '../../sub2api-types';

export function sub2ApiOutputTps({
  outputTokens,
  durationMs,
  firstTokenMs,
}: Pick<Sub2ApiCallRecord, 'outputTokens' | 'durationMs' | 'firstTokenMs'>) {
  if (
    !Number.isSafeInteger(outputTokens) ||
    outputTokens < 0 ||
    durationMs === null ||
    firstTokenMs === null ||
    firstTokenMs < 0
  ) {
    return '–';
  }

  const generationMs = durationMs - firstTokenMs;
  if (!Number.isFinite(generationMs) || generationMs <= 0) return '–';
  const tps = (outputTokens * 1000) / generationMs;
  return Number.isFinite(tps) ? tps.toFixed(1) : '–';
}

export function sub2ApiTimestamp(value: string | null, includeYear = false) {
  const epoch = value ? Date.parse(value) : NaN;
  return Number.isFinite(epoch)
    ? new Date(epoch).toLocaleString('zh-CN', {
        year: includeYear ? 'numeric' : undefined,
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : null;
}

export function sub2ApiPercent(value: number | null, missing = '未知') {
  return value === null
    ? missing
    : `${value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%`;
}

export function sub2ApiResetCountdown(resetAtMs: number | null | undefined, now: number) {
  if (resetAtMs == null || !Number.isSafeInteger(resetAtMs) || resetAtMs <= 0) return '–';
  const remaining = resetAtMs - now;
  if (remaining <= 0) return '现在';
  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

export function sub2ApiCollectionMessage({ collectedAt, collectionError }: Sub2ApiSnapshotStatus) {
  if (collectionError) {
    const status = collectedAt ? '暂时无法采集，显示上次成功的数据。' : '暂时无法采集。';
    return status + collectionError;
  }
  return collectedAt ? null : '等待首次采集…';
}
