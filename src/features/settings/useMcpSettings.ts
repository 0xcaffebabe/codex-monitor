import { useEffect, useState } from 'react';
import { api, post } from '../../api';
import type { IssuedMcpToken, McpSettings } from '../../control-types';
import { copyText } from '../../shared/clipboard';

const endpoint = '/api/mcp/settings';

export function useMcpSettings(notify?: (message: string) => void) {
  const [issuedAt, setIssuedAt] = useState<number | null>(null);
  const [token, setToken] = useState('');
  const [pending, setPending] = useState<'load' | 'issue' | 'revoke' | null>('load');
  const [error, setError] = useState('');
  const url = new URL('/mcp', window.location.origin).href;

  useEffect(() => {
    const abort = new AbortController();
    void api<McpSettings>(endpoint, { signal: abort.signal })
      .then(({ issuedAt }) => setIssuedAt(issuedAt))
      .catch((error: Error) => {
        if (!abort.signal.aborted) setError(error.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setPending(null);
      });
    return () => abort.abort();
  }, []);

  async function update(action: 'issue' | 'revoke') {
    setPending(action);
    setToken('');
    setError('');
    try {
      if (action === 'issue') {
        const result = await post<IssuedMcpToken>(endpoint);
        setIssuedAt(result.issuedAt);
        setToken(result.token);
        notify?.('MCP token 已生成');
      } else {
        await api(endpoint, { method: 'DELETE' });
        setIssuedAt(null);
        notify?.('MCP token 已撤销');
      }
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setPending(null);
    }
  }

  async function copy(target: 'url' | 'token') {
    setError('');
    try {
      await copyText(target === 'url' ? url : token);
      notify?.(target === 'url' ? 'MCP 地址已复制' : 'MCP token 已复制');
    } catch (error) {
      setError((error as Error).message);
    }
  }

  return { url, issuedAt, token, pending, error, update, copy };
}
