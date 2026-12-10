import { createHash } from 'node:crypto';
import path from 'node:path';
import type { PhrasingContent, TableCell } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';
import { z } from 'zod';
import type { ProjectMemoryTopic } from '../src/control-types.js';
import { ProjectFileError, readProjectText, validProjectFilePath } from './project-files.js';

const indexPath = 'memory/README.md';
const indexLimit = 64 * 1024;
const columns = ['主题', '适用范围', '短期', '长期'];
const topicIdLength = 16;
export const memoryTopicIds = z.array(
  z.string().length(topicIdLength).regex(/^[A-Za-z0-9_-]+$/),
).refine((ids) => new Set(ids).size === ids.length);

function inlineText(node: PhrasingContent): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  if (node.type === 'break') return ' ';
  return 'children' in node ? node.children.map(inlineText).join('') : '';
}

const cellText = (cell?: TableCell) =>
  cell?.children.map(inlineText).join('').replace(/[\s\x00-\x1f\x7f]+/gu, ' ').trim() ?? '';

function linkedPath(cell?: TableCell) {
  const link = cell?.children.find((node) => node.type === 'link');
  if (!link) return;
  let relative: string;
  try {
    relative = decodeURIComponent(link.url.split(/[?#]/, 1)[0]);
  } catch {
    return;
  }
  if (!relative || /^[a-z][a-z\d+.-]*:/i.test(relative) ||
      path.posix.isAbsolute(relative) || /[\\\x00-\x1f\x7f]/.test(relative)) return;
  const projectPath = path.posix.join(path.posix.dirname(indexPath), relative);
  if (validProjectFilePath(projectPath)) return projectPath;
}

function parseMemoryIndex(markdown: string) {
  const { children } = fromMarkdown(markdown, {
    extensions: [gfmTable()],
    mdastExtensions: [gfmTableFromMarkdown()],
  });
  const topics = new Map<string, ProjectMemoryTopic>();
  for (const block of children) {
    if (block.type !== 'table') continue;
    const [header, ...rows] = block.children;
    if (header?.children.length !== columns.length ||
        !columns.every((label, index) => cellText(header.children[index]) === label)) continue;
    for (const row of rows) {
      const name = cellText(row.children[0]);
      const scope = cellText(row.children[1]);
      const shortTermPath = linkedPath(row.children[2]);
      const longTermPath = linkedPath(row.children[3]);
      if (!name || (!shortTermPath && !longTermPath)) continue;
      const id = createHash('sha256')
        .update(JSON.stringify([name, scope, shortTermPath, longTermPath]))
        .digest('base64url').slice(0, topicIdLength);
      topics.set(id, {
        id,
        name,
        scope,
        ...(shortTermPath ? { shortTermPath } : {}),
        ...(longTermPath ? { longTermPath } : {}),
      });
    }
  }
  return [...topics.values()];
}

export async function readProjectMemoryTopics(projectPath: string, signal?: AbortSignal) {
  try {
    return parseMemoryIndex(await readProjectText(projectPath, indexPath, indexLimit, signal));
  } catch (error) {
    if (error instanceof ProjectFileError && error.status === 404) return [];
    throw error;
  }
}

export function withProjectMemory(prompt: string, topics: ProjectMemoryTopic[]) {
  if (!topics.length) return prompt;
  const context = [
    '## 相关记忆主题',
    '需要更多上下文时，按需查阅与当前需求相关的记忆。路径相对于当前会话的工作目录。',
    ...topics.flatMap((topic) => [
      '- ' + topic.name,
      '  - 适用范围 ' + topic.scope,
      ...(topic.shortTermPath ? ['  - 短期记忆 ' + topic.shortTermPath] : []),
      ...(topic.longTermPath ? ['  - 长期记忆 ' + topic.longTermPath] : []),
    ]),
  ].join('\n');
  return prompt ? prompt + '\n\n' + context : context;
}
