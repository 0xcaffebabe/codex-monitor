import type { Attachment } from '../../attachment-types';

export function attachmentKind({ name, type }: Attachment) {
  if (
    /^image\/(?:png|jpeg|webp|gif|bmp|avif)$/i.test(type) ||
    /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(name)
  )
    return 'image';
  if (
    /^(?:text\/|application\/(?:json|xml)(?:$|;))/i.test(type) ||
    /\.(?:txt|md|markdown|csv|tsv|log|jsonl?|xml|ya?ml|toml|ini)$/i.test(name)
  )
    return 'text';
  return 'download';
}

export const sizeLabel = (size: number) =>
  size >= 1024 * 1024
    ? `${(size / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.ceil(size / 1024))} KB`;
