import { useEffect, useRef, useState } from 'react';
import { apiBlob } from '../../api';
import type { Attachment } from '../../attachment-types';
import { fetchImagePreview } from '../../shared/image-preview';
import { workspaceUrl } from '../../workspace-scope';
import { attachmentKind } from './attachment-model';

const maxTextBytes = 256 * 1024;
type Preview =
  | { kind: 'image'; url: string }
  | { kind: 'text'; text: string; partial: boolean }
  | { kind: 'download' };

async function readText(blob: Blob): Promise<Preview> {
  const partial = blob.size > maxTextBytes;
  const bytes = new Uint8Array(await blob.slice(0, maxTextBytes).arrayBuffer());
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: partial });
    if (!/[\u0000-\u0008\u000e-\u001f\u007f]/.test(text)) return { kind: 'text', text, partial };
  } catch {
    // A text filename or MIME type can also be attached to binary data.
  }
  return { kind: 'download' };
}

export function useAttachmentPreview(attachment: Attachment, workspaceId?: string) {
  const route = workspaceUrl(`/api/uploads/${encodeURIComponent(attachment.id)}`, workspaceId);
  const kind = attachmentKind(attachment);
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const downloadRequest = useRef<AbortController>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let imageUrl: string | undefined;
    setPreview(undefined);
    setError('');
    void (async () => {
      try {
        if (kind === 'image') {
          const blob = await fetchImagePreview(route, 'preview', signal);
          if (signal.aborted) return;
          imageUrl = URL.createObjectURL(blob);
          setPreview({ kind: 'image', url: imageUrl });
        } else if (kind === 'text') {
          const result = await readText(await apiBlob(route, { signal }, '附件读取失败'));
          if (!signal.aborted) setPreview(result);
        } else {
          setPreview({ kind: 'download' });
        }
      } catch (error) {
        if (!signal.aborted) setError((error as Error).message);
      }
    })();
    return () => {
      controller.abort();
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [kind, route]);

  useEffect(() => () => downloadRequest.current?.abort(), []);

  async function download() {
    if (downloadRequest.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    downloadRequest.current = controller;
    setDownloading(true);
    setDownloadError('');
    try {
      const blob = await apiBlob(route, { signal }, '附件下载失败');
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.name;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (error) {
      if (!signal.aborted) setDownloadError((error as Error).message);
    } finally {
      downloadRequest.current = null;
      if (!signal.aborted) setDownloading(false);
    }
  }

  return {
    preview,
    error,
    downloading,
    downloadError,
    download,
    onImageError: () => setError('图片文件损坏或无法显示'),
  };
}
