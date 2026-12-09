import { useEffect, useMemo, useState } from 'react';
import { taskKey, type OverviewTask } from './running-overview-model';

type OverviewLayout = 'focus' | 'grid';

function readLayout(storageKey: string, fallback: OverviewLayout): OverviewLayout {
  try {
    const saved = localStorage.getItem(storageKey);
    return saved === 'focus' || saved === 'grid' ? saved : fallback;
  } catch {
    return fallback;
  }
}

function readTaskOrder(storageKey: string): string[] {
  try {
    const order: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(order) ? order.filter((key) => typeof key === 'string') : [];
  } catch {
    return [];
  }
}

/** Track panes for this visit while preserving only explicit user reordering across visits. */
export function useRunningOverview(userId: string, active: OverviewTask[], catalogId?: string) {
  const storageKey = `codex-monitor.overview-order.v1.${userId}`;
  const layoutKey = `codex-monitor.overview-layout.${userId}${catalogId ? '.' + catalogId : ''}`;
  const [layout, setLayout] = useState(() => readLayout(layoutKey, catalogId ? 'grid' : 'focus'));
  const [trackedTasks, setTrackedTasks] = useState(active);
  const [preferredOrder, setPreferredOrder] = useState(() =>
    catalogId ? [] : readTaskOrder(storageKey),
  );
  const [sortStatus, setSortStatus] = useState('');

  useEffect(() => {
    setTrackedTasks((previous) => {
      const currentKeys = new Set(active.map(taskKey));
      const retained = catalogId
        ? previous.filter((task) => currentKeys.has(taskKey(task)))
        : previous;
      const known = new Set(retained.map(taskKey));
      const added = active.filter((task) => !known.has(taskKey(task)));
      if (added.length) return [...retained, ...added];
      return retained.length === previous.length ? previous : retained;
    });
  }, [active, catalogId]);

  const current = new Map(active.map((item) => [taskKey(item), item]));
  const ordered = useMemo(() => {
    const rank = new Map(preferredOrder.map((key, index) => [key, index]));
    const position = (task: OverviewTask) => rank.get(taskKey(task)) ?? preferredOrder.length;
    return [...trackedTasks].sort((left, right) => position(left) - position(right));
  }, [trackedTasks, preferredOrder]);
  const tasks = catalogId ? ordered.filter((task) => current.has(taskKey(task))) : ordered;

  function changeLayout(next: OverviewLayout) {
    setLayout(next);
    try {
      localStorage.setItem(layoutKey, next);
    } catch {
      // The layout is still available for this visit.
    }
  }

  function showTask(task: OverviewTask) {
    const key = taskKey(task);
    setTrackedTasks((previous) =>
      previous.some((item) => taskKey(item) === key) ? previous : [...previous, task],
    );
    setPreferredOrder((previous) => [key, ...previous.filter((item) => item !== key)]);
  }

  function dismissTask(key: string) {
    setTrackedTasks((previous) => previous.filter((item) => taskKey(item) !== key));
  }

  function moveTask(source: string, target: string) {
    const order = tasks.map(taskKey);
    const from = order.indexOf(source);
    const to = order.indexOf(target);
    if (from < 0 || to < 0 || from === to) return false;

    order.splice(from, 1);
    order.splice(to, 0, source);
    setPreferredOrder(order);
    const title = (current.get(source) ?? tasks[from]).session.title;
    setSortStatus(`${title || '会话'}已移动到第 ${to + 1} 位`);
    try {
      localStorage.setItem(storageKey, JSON.stringify(order));
    } catch {
      // Reordering still works during this visit when browser storage is unavailable.
    }
    return true;
  }

  return { tasks, current, sortStatus, showTask, dismissTask, moveTask, layout, changeLayout };
}
