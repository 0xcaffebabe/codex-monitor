import { Download, FileText, LoaderCircle, X } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import type { Attachment } from '../../attachment-types';
import { sizeLabel } from './attachment-model';
import { useAttachmentPreview } from './useAttachmentPreview';

export function AttachmentPreviewDialog({
  attachment,
  workspaceId,
  onClose,
}: {
  attachment: Attachment;
  workspaceId?: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { preview, error, downloading, downloadError, download, onImageError } =
    useAttachmentPreview(attachment, workspaceId);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function close() {
    dialog.current?.close();
    onClose();
  }

  return (
    <dialog
      ref={dialog}
      className="file-preview-dialog attachment-preview-dialog"
      aria-label="附件预览"
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <header className="file-preview-header">
        <FileText size={21} aria-hidden="true" />
        <div>
          <h2 title={attachment.name}>{attachment.name}</h2>
          <p>{sizeLabel(attachment.size)}</p>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={downloading}
          onClick={() => void download()}
        >
          {downloading ? <LoaderCircle className="spin" size={16} /> : <Download size={16} />}
          {downloading ? '正在下载…' : '下载附件'}
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭附件预览"
          onClick={close}
          autoFocus
        >
          <X size={20} aria-hidden="true" />
        </button>
      </header>
      {downloadError && (
        <p className="file-preview-note" role="alert">
          {downloadError}
        </p>
      )}
      {preview?.kind === 'text' && preview.partial && (
        <div className="file-preview-note" role="status">
          显示部分内容，可下载查看完整文件
        </div>
      )}
      <div className="file-preview-body">
        {error ? (
          <div className="file-preview-state" role="alert">
            {error}
          </div>
        ) : !preview ? (
          <div className="file-preview-state" role="status">
            <LoaderCircle className="spin" size={20} aria-hidden="true" />
            正在加载附件…
          </div>
        ) : preview.kind === 'image' ? (
          <div className="file-preview-image">
            <img src={preview.url} alt={attachment.name} onError={onImageError} />
          </div>
        ) : preview.kind === 'text' ? (
          <pre className="attachment-preview-text" aria-label="附件内容" tabIndex={0}>
            {preview.text || '空文件'}
          </pre>
        ) : (
          <div className="file-preview-state">此文件格式暂不支持在线预览，可下载查看。</div>
        )}
      </div>
    </dialog>
  );
}
