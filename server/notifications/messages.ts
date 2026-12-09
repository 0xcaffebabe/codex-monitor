import type { MainNodeCompletion, MainNodeManagingSession } from '../../src/types.js';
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

export function completionCardTitle({ project, title, sessionId, kind }: TurnEndEvent, failed = kind === 'session.failed') {
  const projectLabel = compactLabel(project, 22) || '未指定项目';
  const sessionTitle = compactLabel(title, 54);
  const sessionLabel = !sessionTitle || sessionTitle === '未命名会话'
    ? `未命名会话 (${sessionId.slice(-8)})`
    : sessionTitle;
  return `${projectLabel} · ${sessionLabel} · ${failed ? '运行失败' : '已结束'}`;
}

function metadata(label: string, value: string) {
  const text = value.replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>~!&]/g, '\\$&');
  return `**${label}** ${text}`;
}

export function mainNodeManagementLink(publicUrl: string, { workspaceId, projectId, sessionId }: MainNodeManagingSession) {
  if (!publicUrl) return '';
  const url = new URL('/main-node', publicUrl);
  url.search = new URLSearchParams({ workspace: workspaceId, project: projectId, session: sessionId }).toString();
  return '[打开当前负责会话](<' + url.href + '>)';
}

export function notificationMessage(
  event: Exclude<NotificationEvent, { kind: 'session.input_resolved' }>,
  workspace: { id: string; name: string },
  publicUrl: string,
  aggregate?: { result: MainNodeCompletion; failed: boolean; finishedAt: number },
) {
  const ended = isTurnEndEvent(event);
  const failed = aggregate?.failed ?? event.kind === 'session.failed';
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
    }).format(aggregate?.finishedAt ?? event.occurredAt);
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
    const label = aggregate ? '查看主会话收尾结果' : failed ? '查看失败轮次' : ended ? '查看本轮结果' : '查看会话';
    lines.push('', `[${label}](<${url.href}>)`);
    if (aggregate?.result.origin) {
      const { sessionId, turnId } = aggregate.result.origin;
      url.searchParams.set('session', sessionId);
      url.searchParams.set('result', turnId);
      lines.push('', `[查看来源轮次](<${url.href}>)`);
    }
  }
  if (aggregate?.result.resumeFailed) lines.push('', '主会话续跑投递失败。');
  if (aggregate?.result.issueCount) {
    const { issues, issueCount } = aggregate.result;
    lines.push('', `**${issueCount} 个子任务未成功**`);
    for (const issue of issues) {
      const status = {
        failed: '失败', interrupted: '中断', cancelled: '已取消',
        delivery_failed: '投递失败', workspace_not_found: '工作空间已移除',
      }[issue.status];
      const id = issue.sessionId ?? issue.requestId;
      const label = `${issue.sessionId ? '子会话' : '请求'} ${id}`;
      if (publicUrl && issue.sessionId) {
        const url = new URL(publicUrl);
        url.searchParams.set('workspace', issue.workspaceId);
        url.searchParams.set('session', issue.sessionId);
        url.searchParams.set('view', 'attention');
        if (issue.turnId) url.searchParams.set('result', issue.turnId);
        lines.push(`- ${status} · [${label}](<${url.href}>)`);
      } else {
        lines.push(`- ${status} · ${label}`);
      }
    }
    if (issueCount > issues.length) lines.push(`另有 ${issueCount - issues.length} 项，请查看主会话。`);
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
