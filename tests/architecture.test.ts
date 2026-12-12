import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkArchitecture } from '../scripts/check-architecture.js';

function inspect(files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'monitor-architecture-'));
  try {
    for (const [file, source] of Object.entries(files)) {
      const target = path.join(root, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, source);
    }
    return checkArchitecture(root).violations;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('architecture confines recent session snapshots to the authenticated gateway', () => {
  const errors = inspect({
    'server/workspaces/recent-sessions.ts': 'export class RecentSessionCache {}',
    'server/workspaces/gateway.ts': 'import "./recent-sessions.js";',
    'server/source.ts': 'import "./workspaces/recent-sessions.js";',
  });
  assert.deepEqual(errors, ['server/source.ts:1: recent session snapshots belong to the authenticated workspace gateway']);
});

test('architecture confines overview progress to the authenticated gateway', () => {
  const errors = inspect({
    'server/workspaces/overview-progress.ts': 'export class OverviewProgressCache {}',
    'server/workspaces/gateway.ts': 'import "./overview-progress.js";',
    'server/client/connection.ts': 'import "../workspaces/overview-progress.js";',
  });
  assert.deepEqual(errors, ['server/client/connection.ts:1: overview progress belongs to the authenticated workspace gateway']);
});

test('architecture confines latency probes to the authenticated gateway', () => {
  const errors = inspect({
    'server/workspaces/latency.ts': 'export function streamLatency() {}',
    'server/workspaces/gateway.ts': 'import "./latency.js";',
    'server/client/connection.ts': 'import "../workspaces/latency.js";',
  });
  assert.deepEqual(errors, ['server/client/connection.ts:1: latency probes belong to the authenticated workspace gateway']);
});

test('architecture rejects unreachable frontend implementations while allowing shared contracts', () => {
  assert.deepEqual(
    inspect({
      'src/main.tsx': 'import "./app/App.js";',
      'src/app/App.tsx': 'export const load = () => import("../features/view.js");',
      'src/features/view.ts': 'export type Data = import("./model.js").Data;',
      'src/features/model.ts': 'export type Data = string;',
      'src/control-types.ts': 'export type ServerOnly = string;',
      'src/features/retired.tsx': 'export const Retired = () => null;',
    }),
    ['src/features/retired.tsx: frontend module has no production caller'],
  );
});

test('architecture accepts shared contracts, pure product vocabulary and lazy feature imports', () => {
  assert.deepEqual(
    inspect({
      'src/types.ts': 'export type Session = { id: string };',
      'src/shared/git-commit-shortcuts.ts': 'export const prompt = "commit";',
      'server/control.ts':
        'import type { Session } from "../src/types.js"; import { prompt } from "../src/shared/git-commit-shortcuts.js";',
      'src/app/App.tsx': 'export const view = () => import("../features/view.js");',
      'src/features/view.ts': 'export type Session = import("../types.js").Session;',
    }),
    [],
  );
});

test('architecture separates view state, domain hooks and the canonical HTTP transport', () => {
  assert.deepEqual(
    inspect({
      'src/features/View.tsx': 'import { useData } from "./useData.js";',
      'src/features/useData.ts':
        'import { api } from "../api.js"; export const useData = () => localStorage.getItem("key");',
      'src/api.ts': 'export const api = () => fetch("/api");',
    }),
    [],
  );
  const errors = inspect({
    'src/features/View.tsx': 'import { api } from "../api.js"; const storage = sessionStorage;',
    'src/features/useData.ts': 'const request = globalThis.fetch; request("/api");',
    'src/api.ts': 'export const api = () => fetch("/api");',
  });
  assert.ok(errors.some((error) => error.includes('views must use domain hooks')));
  assert.ok(errors.some((error) => error.includes('views cannot own browser persistence')));
  assert.ok(errors.some((error) => error.includes('browser HTTP requests must use src/api.ts')));
});

test('architecture catches global-object HTTP and storage access without confusing data properties', () => {
  for (const source of [
    'window.fetch("/api"); window.localStorage.setItem("key", "value");',
    'globalThis["fetch"]("/api"); globalThis["sessionStorage"].getItem("key");',
    'const {fetch: request, localStorage: storage} = self; request("/api"); storage.getItem("key");',
  ]) {
    const errors = inspect({ 'src/features/View.tsx': source });
    assert.ok(
      errors.some((error) => error.includes('browser HTTP requests must use src/api.ts')),
      source,
    );
    assert.ok(
      errors.some((error) => error.includes('views cannot own browser persistence')),
      source,
    );
  }
  assert.deepEqual(
    inspect({
      'src/features/View.tsx':
        'const data = {fetch: "cached", localStorage: "label"}; export const label = data.fetch + data.localStorage;',
    }),
    [],
  );
});

test('architecture keeps workspace and Main Node routes out of shared session navigation', () => {
  const errors = inspect({
    'src/main.tsx': 'import "./features/workspace/TaskDock.js"; import "./features/workspace/SessionPanes.js"; import "./features/workspace/RunningOverview.js";',
    'src/features/workspace/TaskDock.tsx': 'import "../../workspace-scope.js";',
    'src/features/workspace/SessionPanes.tsx': 'import "../main-node/useMainNode.js";',
    'src/features/workspace/RunningOverview.tsx': 'import "../../workspace-scope.js";',
    'src/features/main-node/useMainNode.ts': 'export const link = "/main-node";',
    'src/workspace-scope.ts': 'export const link = "/";',
  });
  assert.equal(errors.length, 3);
  assert.ok(errors.every((error) => error.endsWith('shared session navigation must receive routes from its caller')));
});

test('architecture resolves .js imports and detects cycles through type imports and re-exports', () => {
  const errors = inspect({
    'server/store.ts': 'export type { Query } from "./query.js";',
    'server/query.ts': 'export type Query = import("./store.js").Query;',
  });
  assert.deepEqual(errors, ['dependency cycle: server/query.ts, server/store.ts']);
});

test('architecture keeps the public MCP adapter on the central Server', () => {
  const files = {
    'server/mcp/http.ts': 'import { createMcpHandler } from "@modelcontextprotocol/server";',
    'server/server-app.ts': 'import "./mcp/http.js";',
  };
  assert.deepEqual(inspect(files), []);
  assert.deepEqual(inspect({
    ...files,
    'server/client/runtime.ts': 'import "../mcp/http.js"; import "@modelcontextprotocol/node";',
  }), [
    'server/client/runtime.ts:1: only the central Server may mount the MCP adapter',
    'server/client/runtime.ts:1: the MCP SDK belongs to the Server MCP adapter',
    'server/client/runtime.ts:1: workspace Clients and their protocol cannot depend on MCP',
  ]);
});

test('architecture prevents workspace Clients from owning the central turn wait ledger', () => {
  const violations = inspect({
    'server/client/connection.ts': "import type { TurnWaits } from '../turn-waits/service.js';",
    'server/turn-waits/service.ts': 'export type TurnWaits = unknown;',
  });
  assert.deepEqual(violations, [
    'server/client/connection.ts:1: wait subscriptions and their SQLite ledger belong to the central Server',
  ]);
});

test('architecture keeps durable managed wait scheduling on the central Server', () => {
  assert.deepEqual(inspect({
    'server/client/connection.ts': "import '../turn-waits/managed.js';",
    'server/turn-waits/managed.ts': 'export const managed = true;',
  }), [
    'server/client/connection.ts:1: only the central Server owns managed turn waits and continuations',
  ]);
});

test('architecture keeps the Main Node task notification ledger off workspace Clients', () => {
  assert.deepEqual(inspect({
    'server/client/connection.ts': "import '../notifications/main-node-tasks.js';",
    'server/notifications/main-node-tasks.ts': 'export const tasks = true;',
  }), [
    'server/client/connection.ts:1: Main Node task notification state belongs to the central Server',
  ]);
});

test('architecture keeps project memory reads and composition in workspace control', () => {
  assert.deepEqual(inspect({
    'server/project-memory.ts': 'export const topics = true;',
    'server/control.ts': "import './project-memory.js';",
    'server/server-app.ts': "import './project-memory.js';",
  }), [
    'server/server-app.ts:1: project memory reads and prompt composition belong to workspace control',
  ]);
});

test('architecture detects runtime cycles through dynamic imports and require', () => {
  const errors = inspect({
    'server/first.ts': 'export const load = () => import("./second.js");',
    'server/second.ts': 'const first = require("./first.js");',
  });
  assert.deepEqual(errors, ['dependency cycle: server/first.ts, server/second.ts']);
});

test('architecture rejects server UI coupling even through erased types', () => {
  assert.match(
    inspect({
      'server/service.ts': 'import type { View } from "../src/features/view.js";',
      'src/features/view.ts': 'export type View = string;',
    }).join('\n'),
    /server may only depend on shared contracts/,
  );
});

test('architecture rejects browser server imports and shared feature re-exports', () => {
  const errors = inspect({
    'src/features/view.ts': 'import "../../server/service.js";',
    'src/shared/index.ts': 'export * from "../features/view.js";',
    'server/service.ts': 'export const value = 1;',
  });
  assert.ok(errors.some((error) => error.includes('browser source cannot depend on server')));
  assert.ok(errors.some((error) => error.includes('shared code cannot depend on features')));
});

test('architecture rejects framework and storage dependencies hidden behind pure-model helpers', () => {
  const errors = inspect({
    'src/features/session/session-model.ts': 'import { read } from "./helper.js"; export { read };',
    'src/features/session/helper.ts':
      'import React from "react"; export const read = () => globalThis.localStorage.getItem("key");',
  });
  assert.ok(errors.some((error) => error.includes('platform global localStorage')));
  assert.ok(errors.some((error) => error.includes('cannot depend on external module react')));
});

test('architecture protects shared contracts and the Lark vocabulary from platform dependencies', () => {
  const errors = inspect({
    'src/control-types.ts': 'export const data = fetch("/api");',
    'src/shared/git-commit-shortcuts.ts': 'import fs from "node:fs";',
  });
  assert.ok(errors.some((error) => error.includes('platform global fetch')));
  assert.ok(errors.some((error) => error.includes('cannot depend on external module node:fs')));
});

test('architecture rejects captured global capabilities and computed global access in pure models', () => {
  const errors = inspect({
    'src/types.ts':
      'const storage = localStorage; const send = fetch; use(fetch); const { fetch: request } = globalThis; export const read = globalThis["fetch"];',
  });
  assert.ok(errors.some((error) => error.includes('platform global localStorage')));
  assert.ok(errors.some((error) => error.includes('platform global fetch')));
  assert.ok(errors.some((error) => error.includes('platform global globalThis')));
});

test('architecture allows ordinary property names in pure data and rejects stylesheet effects', () => {
  assert.deepEqual(
    inspect({
      'src/types.ts':
        'const options = { fetch: 1, localStorage: "value" }; export const value = options.fetch;',
    }),
    [],
  );
  assert.match(
    inspect({
      'src/features/session/session-model.ts': 'import "./styles.css";',
    }).join('\n'),
    /pure model cannot depend on external module \.\/styles\.css/,
  );
});

test('architecture ignores dependency-looking comments, strings and non-code assets', () => {
  assert.deepEqual(
    inspect({
      'src/types.ts':
        '// fetch("/api"); import "./missing.js";\nexport const example = "localStorage";',
      'src/app/App.tsx': 'import "../styles.css";',
    }),
    [],
  );
});

test('architecture fails closed for missing local imports and computed module paths', () => {
  const errors = inspect({
    'server/service.ts': 'import "./missing.js"; const load = (file: string) => import(file);',
  });
  assert.ok(errors.some((error) => error.includes('unresolved local dependency ./missing.js')));
  assert.ok(errors.some((error) => error.includes('module paths must be string literals')));
});
