export type SessionFileLink = {
  id: string;
  offset: number;
  path: string;
  line?: number;
  endLine?: number;
  visualization?: { length: number; title?: string };
};

export type SessionFilePreview = {
  name: string;
  path: string;
  size: number;
} & (
  | { kind: 'image' | 'download' }
  | { kind: 'visualization'; html: string }
  | {
      kind: 'text' | 'markdown';
      lines: string[];
      startLine: number;
      line?: number;
      endLine?: number;
      partial: boolean;
    }
);
