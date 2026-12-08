import { isTurnEndEvent, type NotificationEvent, type TurnEndEvent } from './events.js';

const titleSegments = new Intl.Segmenter();

function compactLabel(value: string, limit: number) {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  let end = 0;
  for (const { index, segment } of titleSegments.segment(text)) {
    if (index + segment.length >= limit) break;
    end = index + segment.length;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

export function completionCardTitle({ project, title, sessionId, kind }: TurnEndEvent) {
  const projectLabel = compactLabel(project, 22) || '未指定项目';
  const sessionTitle = compactLabel(title, 54);
  const sessionLabel = !sessionTitle || sessionTitle === '未命名会话'
    ? `未命名会话 (${sessionId.slice(-8)})`
    : sessionTitle;
  return `${projectLabel} · ${sessionLabel} · ${kind === 'session.failed' ? '运行失败' : '已结束'}`;
}

function metadata(label: string, value: string) {
  const text = value.replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>~!&]/g, '\\$&');
  return `**${label}** ${text}`;
}

export function notificationMessage(
  event: Exclude<NotificationEvent, { kind: 'session.input_resolved' }>,
  workspace: { id: string; name: string },
  publicUrl: string,
) {
  const ended = isTurnEndEvent(event);
  const failed = event.kind === 'session.failed';
  const lines = ended ? [
    metadata('工作空间', workspace.name),
    metadata('会话', event.title),
    metadata('项目', event.project),
  ] : [
    '🙋 Codex 需要你选择或回答',
    `工作空间：${workspace.name}`,
    `会话：${event.title}`,
    `项目：${event.project}`,
  ];
  if (ended) {
    const date = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Hong_Kong',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(event.occurredAt);
    lines.push(metadata(failed ? '失败时间' : '完成时间', `${date} (UTC+8)`));
  }
  // Keep navigation above the reply so it stays visible in long cards.
  if (publicUrl) {
    const url = new URL(publicUrl);
    url.searchParams.set('session', event.sessionId);
    url.searchParams.set('workspace', workspace.id);
    url.searchParams.set('view', 'attention');
    if (ended) url.searchParams.set('result', event.turnId);
    else url.searchParams.set('request', event.requestId);
    const label = failed ? '查看失败轮次' : ended ? '查看本轮结果' : '查看会话';
    lines.push('', `[${label}](<${url.href}>)`);
  }
  if (event.kind === 'session.completed') {
    if (event.summary.trim()) lines.push('', `**回复内容**\n\n${event.summary}`);
  } else if (event.kind === 'session.input_required') {
    event.questions.forEach((question, index) => {
      lines.push('', `${index + 1}. ${question.title}`);
      question.options.forEach((option, i) => lines.push(`  ${i + 1}) ${option}`));
    });
    lines.push('', '请在 Codex 中选择或回复。');
  }
  return lines.join('\n');
}
