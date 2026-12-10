import type { TimelineActivitySummary } from '../../types';

const toolTime = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function ActivityTimeRange({ range: { startAt, endAt } }: {
  range: NonNullable<TimelineActivitySummary['timeRange']>;
}) {
  return (
    <span className="activity-time">
      <time dateTime={new Date(startAt).toISOString()}
        title={`最早活动：${new Date(startAt).toLocaleString('zh-CN', { hourCycle: 'h23' })}`}>
        {toolTime.format(startAt)}
      </time>
      {' ~ '}
      <time dateTime={new Date(endAt).toISOString()}
        title={`最新活动：${new Date(endAt).toLocaleString('zh-CN', { hourCycle: 'h23' })}`}>
        {toolTime.format(endAt)}
      </time>
    </span>
  );
}
