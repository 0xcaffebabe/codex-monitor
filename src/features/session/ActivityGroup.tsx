import { Activity, ChevronRight, LoaderCircle } from 'lucide-react';
import type { SessionFileLink } from '../../file-preview-types';
import { summarizeTimelineActivity, type TimelineEvent } from '../../types';
import { EventCard } from './EventCard';

const toolTime = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function ActivityGroup({
  events,
  onCopy,
  sessionId,
  workspaceId,
  onOpenFile,
  eventPrefix,
}: {
  events: TimelineEvent[];
  onCopy: (s: string) => void;
  sessionId?: string;
  workspaceId?: string;
  onOpenFile?: (itemId: string, file: SessionFileLink) => void;
  eventPrefix: string;
}) {
  const { tools, reasoning, failed, running } = summarizeTimelineActivity(events);
  const latestTitle = events.findLast((event) => event.kind === 'tool')?.title;
  const counts = tools
    ? [`${tools} 次工具调用`, reasoning ? `${reasoning} 条思考摘要` : ''].filter(Boolean).join(' · ')
    : `${reasoning} 条摘要`;
  let firstAt = Infinity;
  let lastAt = 0;
  for (const { timestamp, lastActivityAt } of events) {
    if (timestamp > 0 && timestamp <= 8.64e15) {
      firstAt = Math.min(firstAt, timestamp);
      lastAt = Math.max(lastAt, timestamp);
    }
    if (lastActivityAt && lastActivityAt > 0 && lastActivityAt <= 8.64e15)
      lastAt = Math.max(lastAt, lastActivityAt);
  }
  if (firstAt === Infinity) firstAt = lastAt;
  return (
    <details className="activity-group">
      <summary className="activity-summary">
        {running ? <LoaderCircle size={14} className="spin" /> : <Activity size={14} />}
        <span className="activity-label" title={latestTitle}>
          {latestTitle ?? (tools ? (running ? '正在执行' : '执行过程') : '思考摘要')}
        </span>
        <small>{counts}</small>
        {failed > 0 && <span className="activity-failed">{failed} 项失败</span>}
        {lastAt > 0 && tools > 0 && (
          <span className="activity-time">
            <time
              dateTime={new Date(firstAt).toISOString()}
              title={`最早活动：${new Date(firstAt).toLocaleString('zh-CN', { hourCycle: 'h23' })}`}
            >
              {toolTime.format(firstAt)}
            </time>
            {' ~ '}
            <time
              dateTime={new Date(lastAt).toISOString()}
              title={`最新活动：${new Date(lastAt).toLocaleString('zh-CN', { hourCycle: 'h23' })}`}
            >
              {toolTime.format(lastAt)}
            </time>
          </span>
        )}
        <ChevronRight size={14} className="activity-chevron" />
      </summary>
      <div className="activity-items">
        {events.map((event) => (
          <EventCard
            key={event.id}
            sessionId={sessionId}
            workspaceId={workspaceId}
            event={event}
            eventPrefix={eventPrefix}
            onCopy={onCopy}
            onOpenFile={onOpenFile}
          />
        ))}
      </div>
    </details>
  );
}
