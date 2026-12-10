import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectMemoryTopic } from '../src/control-types.js';

export const fixtureMemoryTopics = [
  {
    name: 'Codex Monitor',
    scope: '主子会话、Main Code、MCP、Lark 通知及各端部署',
    shortTermPath: 'memory/codex-monitor/short-term.md',
    longTermPath: 'memory/codex-monitor/long-term.md',
  },
  {
    name: 'DSS',
    scope: 'DSS 业务开发、部署与验收',
    shortTermPath: 'memory/dss/short-term.md',
    longTermPath: 'memory/dss/long-term.md',
  },
  {
    name: 'cjp-vm 的 Gitee 代理',
    scope: 'cjp-vm 上访问 Gitee 的共享代理及各公司仓库的 Git 配置',
    shortTermPath: 'memory/cjp-vm-gitee-proxy/short-term.md',
    longTermPath: 'memory/cjp-vm-gitee-proxy/long-term.md',
  },
] satisfies Omit<ProjectMemoryTopic, 'id'>[];

export async function writeMemoryIndex(
  project: string,
  topics: readonly Omit<ProjectMemoryTopic, 'id'>[] = fixtureMemoryTopics,
) {
  const directory = path.join(project, 'memory');
  await mkdir(directory, { recursive: true });
  for (const topic of topics) {
    for (const relative of [topic.shortTermPath, topic.longTermPath]) {
      if (!relative) continue;
      const entry = path.join(project, relative);
      await mkdir(path.dirname(entry), { recursive: true });
      await writeFile(entry, '# ' + topic.name + '\n');
    }
  }
  const index = path.join(directory, 'README.md');
  await writeFile(index, [
    '# 项目记忆索引',
    '',
    '| 主题 | 适用范围 | 短期 | 长期 |',
    '| --- | --- | --- | --- |',
    ...topics.map(({ name, scope, shortTermPath, longTermPath }) => {
      const shortTerm = shortTermPath ? `[短期](${shortTermPath.slice('memory/'.length)})` : '—';
      const longTerm = longTermPath ? `[长期](${longTermPath.slice('memory/'.length)})` : '—';
      return `| ${name} | ${scope} | ${shortTerm} | ${longTerm} |`;
    }),
    '',
  ].join('\n'));
  return index;
}
