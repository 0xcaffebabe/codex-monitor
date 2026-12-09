import { Download, LoaderCircle, MessageSquareQuote, Paperclip, Plus, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Popover } from '../../shared/ui/Popover';
import { sizeLabel } from './attachment-model';
import { AttachmentPreviewDialog } from './AttachmentPreviewDialog';
import { ProjectFilePicker, type ProjectFileOptions } from './ProjectFilePicker';
import { Thumbnail } from './Thumbnail';
import { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, type Attachment } from '../../attachment-types';
import type { useAttachmentPicker } from './useAttachmentPicker';
import { SessionPickerDialog } from '../workspace/SessionPickerDialog';

const takeoverPrompt =
  '请阅读附上的旧会话记录并接手当前任务。沿用旧会话中已确认的目标、约束和决定，核对已经完成的工作，然后从尚未完成的地方继续。';

export function AttachmentPicker({
  workspaceId,
  attachments,
  disabled,
  picker,
  projectFiles,
  children,
}: {
  workspaceId?: string;
  attachments: Attachment[];
  disabled: boolean;
  picker: ReturnType<typeof useAttachmentPicker>;
  projectFiles?: ProjectFileOptions;
  children?: ReactNode;
}) {
  const { input, progress, upload, remove, failedPastes, dismissFailedPaste } = picker;
  const [referencing, setReferencing] = useState(false);
  const [previewId, setPreviewId] = useState<string>();
  const preview = attachments.find((attachment) => attachment.id === previewId);
  const attachmentsDisabled = disabled || !!progress || attachments.length >= MAX_ATTACHMENTS;
  return (
    <div className="attachment-picker">
      <div className={'attachment-toolbar' + (children ? ' has-controls' : '')}>
        <Popover
          label="添加内容"
          icon={<Plus size={17} />}
          className="composer-add-trigger"
          disabled={projectFiles ? disabled : attachmentsDisabled}
        >
          {(close) => (
            <div className="composer-add-options">
              <button
                type="button"
                className="composer-option"
                aria-label="添加附件"
                disabled={attachmentsDisabled}
                onClick={() => {
                  close();
                  input.current?.click();
                }}
              >
                <Paperclip size={18} />
                <span>
                  <strong>添加附件</strong>
                  <small>上传图片或文件，也可直接粘贴、拖入</small>
                </span>
              </button>
              {projectFiles && (
                <ProjectFilePicker
                  key={projectFiles.url}
                  {...projectFiles}
                  disabled={disabled}
                  closeMenu={close}
                />
              )}
              <button
                type="button"
                className="composer-option attachment-reference"
                aria-label="引用会话"
                disabled={attachmentsDisabled}
                onClick={() => {
                  close();
                  setReferencing(true);
                }}
              >
                <MessageSquareQuote size={18} />
                <span>
                  <strong>引用会话</strong>
                  <small>从其他会话添加上下文，支持跨工作空间</small>
                </span>
              </button>
              <p className="composer-menu-hint">
                最多 {MAX_ATTACHMENTS} 个附件，单个不超过 {MAX_UPLOAD_BYTES / 1024 ** 2} MB
              </p>
            </div>
          )}
        </Popover>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          aria-label="上传图片或文件"
          disabled={disabled || !!progress}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files || []);
            event.currentTarget.value = '';
            void upload(files);
          }}
        />
        {children}
      </div>
      {attachments.length > 0 && (
        <ul className="attachment-list" aria-label="待发送附件">
          {attachments.map((attachment) => (
            <li key={attachment.id}>
              <button
                type="button"
                className="attachment-preview-trigger"
                aria-label={`预览附件 ${attachment.name}`}
                aria-haspopup="dialog"
                title={`预览附件 ${attachment.name}`}
                onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  setPreviewId(attachment.id);
                }}
              >
                <span className="attachment-thumbnail" aria-hidden="true">
                  <Thumbnail attachment={attachment} workspaceId={workspaceId} />
                </span>
                <span className="attachment-meta">
                  <strong>{attachment.name}</strong>
                  <small>{sizeLabel(attachment.size)}</small>
                </span>
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label={`移除附件 ${attachment.name}`}
                disabled={disabled || !!progress}
                onClick={() => void remove(attachment.id)}
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {failedPastes.length > 0 && (
        <ul className="attachment-list" aria-label="未上传的粘贴文本">
          {failedPastes.map(({ name, url }) => (
            <li key={url}>
              <a
                className="attachment-preview-trigger"
                href={url}
                download={name}
                aria-label={`下载未上传的粘贴文本 ${name}`}
                title={`下载未上传的粘贴文本 ${name}`}
              >
                <span className="attachment-thumbnail" aria-hidden="true">
                  <Download size={16} />
                </span>
                <span className="attachment-meta">
                  <strong>{name}</strong>
                  <small>未上传 · 下载原文</small>
                </span>
              </a>
              <button
                type="button"
                className="icon-button"
                aria-label={`移除未上传的粘贴文本 ${name}`}
                onClick={() => dismissFailedPaste(url)}
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {progress && (
        <p className="attachment-progress" role="status">
          <LoaderCircle className="spin" size={13} />
          {progress}
        </p>
      )}
      {preview && (
        <AttachmentPreviewDialog
          key={preview.id}
          attachment={preview}
          workspaceId={workspaceId}
          onClose={() => setPreviewId(undefined)}
        />
      )}
      {referencing && (
        <SessionPickerDialog
          mode="reference"
          disabled={disabled || attachments.length >= MAX_ATTACHMENTS}
          progress={progress}
          onReference={(session, action) =>
            picker.reference(session, action === 'takeover' ? takeoverPrompt : undefined)
          }
          onClose={() => setReferencing(false)}
        />
      )}
    </div>
  );
}
