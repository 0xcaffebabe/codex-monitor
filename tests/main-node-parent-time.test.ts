import assert from 'node:assert/strict';
import test from 'node:test';
import { mainNodeSessionPresentation, type MainNodeOverviewBase, type MainNodeOverviewWorkspace } from '../src/control-types.js';
import { mainNodeOverviewPage } from '../src/features/main-node/main-node-overview-model.js';

test('an off-page parent still excludes its linked session from stale standalone rows, not its namesake', () => {
  const target = { workspaceId: 'main', projectId: 'id', projectName: 'work', projectPath: '/work', revision: 'rev' };
  const session = { id: 'shared', title: 'report', project: 'reports', createdAt: 1, updatedAt: 100, status: 'running' as const, archived: false };
  const base: MainNodeOverviewBase = {
    snapshot: 'snapshot', workspaces: ['main', 'linked', 'other'].map((id) => ({ id, name: id, lookupKey: id, online: true })),
    groups: ['first', 'last'].map((id, index) => ({
      parent: { ...session, id, title: id, cwd: '/work', model: '', preview: '', tokens: 0, statusSource: '',
        status: 'completed', executionState: 'available', lastUserMessageAt: 30 - index * 20 },
      associationsComplete: true, unconfirmedDelivery: false,
      links: index ? [{ workspaceId: 'linked', sessionId: 'shared', binding: { state: 'historical' } }] : [],
    })),
  };
  const data: MainNodeOverviewWorkspace = { targets: {}, turns: {}, blockers: { shared: { kind: 'approval' } },
    standalone: [{ ...session, lastUserMessageAt: 20 }] };
  const nodes = new Map(['linked', 'other'].map((id) => [id, { value: data }]));
  const first = mainNodeOverviewPage(base, nodes, target, '', 'all', 1);
  assert.deepEqual(first.counts, { all: 3, running: 1, pending: 1, archived: 0 });
  assert.equal(first.groups.length, 1);
  assert.ok('parent' in first.groups[0]);
  const search = () => mainNodeOverviewPage(base, nodes, target, 'report', 'pending', 5).groups
    .map((group) => 'workspaceId' in group && group.workspaceId);
  assert.deepEqual(search(), ['other']);
  base.groups[1].links = [];
  assert.deepEqual(search(), ['linked', 'other']);
});

test('active Main Node parents keep their own time when an execution is more recent', () => {
  for (const status of ['running', 'waiting'] as const) {
    const parent = { status, updatedAt: 10 };
    assert.deepEqual(mainNodeSessionPresentation(parent, { running: true, updatedAt: 20 }), {
      status: 'running', updatedAt: 10,
    });
    assert.deepEqual(mainNodeSessionPresentation(parent, { running: false, updatedAt: 20 }), parent);
  }
});

test('inactive Main Node parents use the execution time and fall back to their own', () => {
  for (const status of ['completed', 'interrupted', 'failed', 'idle', 'stale'] as const) {
    const parent = { status, updatedAt: 10 };
    assert.deepEqual(mainNodeSessionPresentation(parent, { running: true, updatedAt: 20 }), {
      status: 'running', updatedAt: 20,
    });
    assert.deepEqual(mainNodeSessionPresentation(parent, { running: false, updatedAt: 5 }), {
      status, updatedAt: 5,
    });
    assert.deepEqual(mainNodeSessionPresentation(parent, { running: true }), {
      status: 'running', updatedAt: 10,
    });
    assert.deepEqual(mainNodeSessionPresentation(parent), parent);
  }
});
