import type { TimelineActivitySummary } from '../../types';
import { timeWithSeconds } from '../format';

export function ActivityTimeRange({ range: { startAt, endAt } }: {
  range: NonNullable<TimelineActivitySummary['timeRange']>;
}) {
  return (
    <span className="activity-time">
      <time dateTime={new Date(startAt).toISOString()}
        title={`最早活动：${new Date(startAt).toLocaleString('zh-CN', { hourCycle: 'h23' })}`}>
        {timeWithSeconds(startAt)}
      </time>
      {' ~ '}
      <time dateTime={new Date(endAt).toISOString()}
        title={`最新活动：${new Date(endAt).toLocaleString('zh-CN', { hourCycle: 'h23' })}`}>
        {timeWithSeconds(endAt)}
      </time>
    </span>
  );
}
