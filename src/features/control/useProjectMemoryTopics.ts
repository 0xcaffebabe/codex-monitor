import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { ProjectMemoryTopic, ProjectMemoryTopics } from '../../control-types';

export function useProjectMemoryTopics(url: string | undefined, refresh: number) {
  const [catalog, setCatalog] = useState<{
    url: string;
    topics: ProjectMemoryTopic[];
    selected: ReadonlySet<string>;
  }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void api<ProjectMemoryTopics>(url, { signal: controller.signal })
      .then(({ topics }) => {
        if (controller.signal.aborted) return;
        setCatalog((previous) => ({
          url,
          topics,
          selected: new Set(topics
            .filter(({ id }) => previous?.url === url && previous.selected.has(id))
            .map(({ id }) => id)),
        }));
      })
      .catch(() => {
        // The index is optional. Keep an already loaded selection on a transient read failure.
      });
    return () => controller.abort();
  }, [url, refresh]);

  const current = catalog?.url === url ? catalog : undefined;
  const topics = current?.topics ?? [];
  const selected = topics.filter(({ id }) => current?.selected.has(id));
  function select(id: string, checked: boolean) {
    setCatalog((previous) => {
      if (!previous || previous.url !== url || !previous.topics.some((topic) => topic.id === id))
        return previous;
      const selection = new Set(previous.selected);
      if (checked) selection.add(id);
      else selection.delete(id);
      return { ...previous, selected: selection };
    });
  }
  return { topics, selected, select };
}
