import type { CallToolResult } from '@modelcontextprotocol/server';

export const readOnly = { readOnlyHint: true };
export const write = { readOnlyHint: false, idempotentHint: true };

export function toolResult(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

export function toolError(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] };
}
