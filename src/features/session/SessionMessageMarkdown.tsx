import { ChartNoAxesCombined, FileText } from 'lucide-react';
import type { ComponentProps } from 'react';
import type { SessionFileLink } from '../../file-preview-types';
import { Markdown } from '../../shared/ui/Markdown';
import type { TimelineEvent } from '../../types';

export function SessionMessageMarkdown({
  event,
  browserTitle,
  renderImage,
  onOpenFile,
}: {
  event: Pick<TimelineEvent, 'id' | 'text' | 'files'>;
  browserTitle?: string;
  renderImage?: ComponentProps<typeof Markdown>['renderImage'];
  onOpenFile?: (itemId: string, file: SessionFileLink) => void;
}) {
  if (browserTitle)
    return (
      <div className="markdown">
        <p>{browserTitle}</p>
      </div>
    );

  let text = '';
  let previousEnd = 0;
  let removed = 0;
  const placeholder = '[](#visualization)';
  const visualizations: { file: SessionFileLink; offset: number; removed: number }[] = [];
  // Keep the Markdown in one document so definitions and other references still resolve.
  for (const file of event.files ?? []) {
    if (!file.visualization) continue;
    text += event.text.slice(previousEnd, file.offset) + placeholder;
    const offset = file.offset - removed;
    removed += file.visualization.length - placeholder.length;
    visualizations.push({ file, offset, removed });
    previousEnd = file.offset + file.visualization.length;
  }
  text += event.text.slice(previousEnd);

  const toOriginalOffset = (offset: number) =>
    offset + (visualizations.findLast((link) => link.offset < offset)?.removed ?? 0);

  const renderFile: ComponentProps<typeof Markdown>['renderFile'] = (offset, children) => {
    if (offset === undefined) return null;
    const visualization = visualizations.find((link) => link.offset === offset)?.file;
    const file = visualization ?? event.files?.find((link) => link.offset === toOriginalOffset(offset));
    if (!file) return null;
    const title = visualization?.visualization?.title || visualization?.path.split(/[\\/]/).at(-1);
    if (!onOpenFile)
      return <span title="文件预览需要管理员权限">{title || children || file.path}</span>;
    return (
      <button
        type="button"
        className="markdown-file-link"
        aria-haspopup="dialog"
        aria-label={visualization ? '预览可视化 ' + title : undefined}
        title={file.path}
        onClick={() => onOpenFile(event.id, file)}
      >
        {title || children || file.path}
        {visualization ? <ChartNoAxesCombined size={14} aria-hidden="true" /> : <FileText size={12} aria-hidden="true" />}
      </button>
    );
  };

  return (
    <Markdown
      text={text}
      renderImage={renderImage && ((offset, alt) => renderImage(
        offset === undefined ? undefined : toOriginalOffset(offset),
        alt,
      ))}
      renderFile={event.files ? renderFile : undefined}
    />
  );
}
