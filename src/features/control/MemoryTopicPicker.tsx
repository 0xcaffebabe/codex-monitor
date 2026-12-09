import { BookOpen } from 'lucide-react';
import { useId } from 'react';
import { Popover } from '../../shared/ui/Popover';
import type { useProjectMemoryTopics } from './useProjectMemoryTopics';

export function MemoryTopicPicker({
  topics,
  selected,
  select,
  disabled,
}: ReturnType<typeof useProjectMemoryTopics> & { disabled: boolean }) {
  const id = useId();
  return (
    <div className="new-session-memory">
      <Popover
        label="记忆主题（可选）"
        panelLabel="选择记忆主题"
        icon={<BookOpen size={15} aria-hidden="true" />}
        placement="auto"
        active={selected.length > 0}
        disabled={disabled}
      >
        {() => (
          <div className="memory-topic-options" role="group" aria-label="可选记忆主题">
            {topics.map((topic) => {
              const labelId = id + '-topic-' + topic.id;
              const scopeId = id + '-scope-' + topic.id;
              return (
                <label className="composer-option memory-topic-option" key={topic.id}>
                  <input
                    type="checkbox"
                    aria-labelledby={labelId}
                    aria-describedby={topic.scope ? scopeId : undefined}
                    checked={selected.some(({ id }) => id === topic.id)}
                    disabled={disabled}
                    onChange={(event) => select(topic.id, event.target.checked)}
                  />
                  <span>
                    <strong id={labelId}>{topic.name}</strong>
                    {topic.scope && <small id={scopeId}>{topic.scope}</small>}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </Popover>
      <p className="control-hint" aria-live="polite">
        {selected.length > 0 && '已选 ' + selected.map(({ name }) => name).join('、')}
      </p>
    </div>
  );
}
