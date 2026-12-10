import type { Sub2ApiSnapshotStatus } from '../../sub2api-types';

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

export function sub2ApiCollectionMessage({ collectedAt, collectionError }: Sub2ApiSnapshotStatus) {
  if (collectionError) {
    const status = collectedAt ? '暂时无法采集，显示上次成功的数据。' : '暂时无法采集。';
    return status + collectionError;
  }
  return collectedAt ? null : '等待首次采集…';
}
