import assert from 'node:assert/strict';
import test from 'node:test';
import { mainNodeSessionPresentation } from '../src/control-types.js';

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
