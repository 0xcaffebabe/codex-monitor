import {
  Activity,
  Check,
  CheckCheck,
  ChevronRight,
  Code2,
  Copy,
  LoaderCircle,
  Quote,
  SquareTerminal,
  XCircle,
} from 'lucide-react';
import React from 'react';
import type { SessionFileLink } from '../../file-preview-types';
import { cx, time } from '../../shared/format';
import { browserCompletionTitle, isToolRunning, type TimelineEvent } from '../../types';
import { SessionImage } from './SessionImage';
import { SessionMessageMarkdown } from './SessionMessageMarkdown';

export const EventCard = React.memo(function EventCard({
  event: e,
  sessionId,
  workspaceId,
  onCopy,
  onQuote,
  onOpenFile,
  eventPrefix,
}: {
  event: TimelineEvent;
  sessionId?: string;
  workspaceId?: string;
  onCopy: (s: string) => void;
  onQuote?: (event: TimelineEvent) => void;
  onOpenFile?: (itemId: string, file: SessionFileLink) => void;
  eventPrefix: string;
}) {
  const id = eventPrefix + e.id;
  const renderImage = (offset: number | undefined, alt: string) => {
    const image =
      offset === undefined ? undefined : e.images?.find((image) => image.offset === offset);
    return sessionId && image ? (
      <SessionImage sessionId={sessionId} workspaceId={workspaceId} image={{ ...image, name: alt || image.name }} inline />
    ) : null;
  };
  if (e.kind === 'tool')
    return (
      <details
        className={cx('tool-card', e.status === 'failed' && 'tool-error')}
        id={id}
      >
        <summary>
          <span className="tool-icon">
            <SquareTerminal size={15} />
          </span>
          <strong className={e.title ? 'tool-title' : undefined} title={e.title ?? e.name}>
            {e.title ?? e.name}
          </strong>
          {!e.title && (
            <span className="tool-preview">{e.text.replace(/\s+/g, ' ').slice(0, 90)}</span>
          )}
          <span
            className="tool-result"
            aria-label={isToolRunning(e) ? '执行中' : e.status === 'failed' ? '执行失败' : '已执行'}
          >
            {isToolRunning(e) ? (
              <LoaderCircle size={13} className="spin" />
            ) : e.status === 'failed' ? (
              <XCircle size={13} />
            ) : (
              <Check size={13} />
            )}
          </span>
          {e.durationMs !== undefined && (
            <small>
              {e.durationMs >= 1000
                ? (e.durationMs / 1000).toFixed(1) + 's'
                : Math.round(e.durationMs) + 'ms'}
            </small>
          )}
          <ChevronRight size={14} />
        </summary>
        <div className="tool-body">
          <div className="code-label">
            <span>{e.title && e.name ? `${e.name} · 调用参数` : '调用参数'}</span>
            <button className="icon-button" title="复制工具调用" onClick={() => onCopy(e.text)}>
              <Copy size={13} />
            </button>
          </div>
          <pre>{e.text}</pre>
        </div>
      </details>
    );
  if (e.kind === 'system')
    return (
      <div className="system-event" id={id}>
        <CheckCheck size={13} />
        {e.text}
        <small>{time(e.timestamp)}</small>
      </div>
    );
  const browserTitle = browserCompletionTitle(e);
  const markdown = (
    <SessionMessageMarkdown
      event={e}
      browserTitle={browserTitle}
      renderImage={renderImage}
      onOpenFile={onOpenFile}
    />
  );
  if (e.kind === 'reasoning')
    return (
      <details className="reasoning-card" id={id}>
        <summary>
          <Activity size={14} />
          思考摘要
          <ChevronRight size={13} />
        </summary>
        {markdown}
      </details>
    );
  return (
    <article
      className={cx('message', e.kind === 'user' ? 'user-message' : 'assistant-message')}
      id={id}
    >
      <div className="message-top">
        <span className={e.kind === 'user' ? 'user-avatar' : 'assistant-avatar'}>
          {e.kind === 'user' ? '你' : <Code2 size={17} />}
        </span>
        <strong>{e.kind === 'user' ? '你' : e.kind === 'plan' ? '执行计划' : 'Codex'}</strong>
        {e.phase === 'commentary' && (
          <span className="phase">{browserTitle ? '浏览器操作完成' : '进展更新'}</span>
        )}
        <time>{time(e.timestamp)}</time>
        <div className="message-actions">
          {onQuote && (e.kind === 'user' || e.kind === 'assistant') && !browserTitle && e.text.trim() && (
            <button
              type="button"
              className="icon-button"
              title="引用消息"
              aria-label="引用消息"
              onClick={() => onQuote(e)}
            >
              <Quote size={14} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            title="复制消息"
            onClick={() => onCopy(browserTitle ?? e.text)}
          >
            <Copy size={14} />
          </button>
        </div>
      </div>
      <div className="message-content">
        {markdown}
      </div>
    </article>
  );
});
