import { Activity, ChevronRight, LoaderCircle } from 'lucide-react';
import type { SessionFileLink } from '../../file-preview-types';
import { ActivityTimeRange } from '../../shared/ui/ActivityTimeRange';
import { summarizeTimelineActivity, type TimelineEvent } from '../../types';
import { EventCard } from './EventCard';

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
  const { tools, reasoning, failed, running, timeRange } = summarizeTimelineActivity(events);
  const latestTitle = events.findLast((event) => event.kind === 'tool')?.title;
  const counts = tools
    ? [`${tools} 次工具调用`, reasoning ? `${reasoning} 条思考摘要` : ''].filter(Boolean).join(' · ')
    : `${reasoning} 条摘要`;
  return (
    <details className="activity-group">
      <summary className="activity-summary">
        {running ? <LoaderCircle size={14} className="spin" /> : <Activity size={14} />}
        <span className="activity-label" title={latestTitle}>
          {latestTitle ?? (tools ? (running ? '正在执行' : '执行过程') : '思考摘要')}
        </span>
        <small>{counts}</small>
        {failed > 0 && <span className="activity-failed">{failed} 项失败</span>}
        {timeRange && tools > 0 && <ActivityTimeRange range={timeRange} />}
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
