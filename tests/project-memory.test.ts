import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readProjectMemoryTopics } from '../server/project-memory.js';
import { fixtureMemoryTopics, writeMemoryIndex } from './project-memory-fixture.js';

test('the project memory catalog reads Markdown columns and resolves links relative to the index', async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), 'monitor-project-memory-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  assert.deepEqual(await readProjectMemoryTopics(project), []);
  const index = await writeMemoryIndex(project);
  const topics = await readProjectMemoryTopics(project);
  assert.deepEqual(topics.map(({ id, ...topic }) => {
    assert.match(id, /^[A-Za-z0-9_-]{16}$/);
    return topic;
  }), fixtureMemoryTopics);
  for (const topic of topics)
    assert.equal(await readFile(path.join(project, topic.shortTermPath), 'utf8'), '# ' + topic.name + '\n');

  await appendFile(index, [
    '| **发布** | 验收 \\| 回滚 | [短期](./release/short%20term.md#todo) | [长期](../docs/长期.md) |',
    '| 外链 | 无 | [短期](https://example.invalid/note.md) | [长期](release/long.md) |',
    '| 越界 | 无 | [短期](../../secret.md) | [长期](release/long.md) |',
    '| Windows | 无 | [短期](C:/secret.md) | [长期](release/long.md) |',
    '| 绝对路径 | 无 | [短期](/etc/hosts) | [长期](release/long.md) |',
    '| 项目元数据 | 无 | [短期](../.git/config) | [长期](release/long.md) |',
    '| 缺少入口 | 无 | 暂无 | [长期](release/long.md) |',
    '',
    '~~~',
    '| 主题 | 适用范围 | 短期 | 长期 |',
    '| --- | --- | --- | --- |',
    '| 示例 | 无 | [短期](example/short.md) | [长期](example/long.md) |',
    '~~~',
    '',
  ].join('\n'));
  const updated = await readProjectMemoryTopics(project);
  assert.deepEqual(updated.slice(0, 3), topics);
  assert.equal(updated.length, 4);
  const { id, ...added } = updated[3];
  assert.notEqual(id, topics[0].id);
  assert.deepEqual(added, {
    name: '发布',
    scope: '验收 | 回滚',
    shortTermPath: 'memory/release/short term.md',
    longTermPath: 'docs/长期.md',
  });
  await writeFile(index, Buffer.alloc(64 * 1024 + 1, 0x20));
  await assert.rejects(readProjectMemoryTopics(project), { status: 413 });
});

test('a linked memory index cannot be read from outside the project', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'monitor-project-memory-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const localIndex = await writeMemoryIndex(project, []);
  const externalIndex = await writeMemoryIndex(path.join(root, 'external'));
  await rm(localIndex);
  await symlink(externalIndex, localIndex);
  await assert.rejects(readProjectMemoryTopics(project), { status: 403 });
});
