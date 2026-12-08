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
  const agentPrompt = token
    ? [
        '请直接在当前 Agent 的 MCP 客户端中添加或更新 codex-monitor，使用 Streamable HTTP。',
        '',
        'Codex 请将以下配置合并到当前使用的 config.toml。其他客户端请按支持的格式配置同一个 URL 和 Authorization 请求头。',
        '',
        '```toml',
        '[mcp_servers.codex-monitor]',
        `url = ${JSON.stringify(url)}`,
        `http_headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }`,
        '```',
        '',
        '保存并加载配置后，请检查工具列表中是否有 codex_monitor_list_workspaces。告诉我配置位置、验证结果和需要的重启操作，回复时隐藏 token。',
      ].join('\n')
    : '';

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

  async function copy(target: 'url' | 'token' | 'agentPrompt') {
    const { value, label } = {
      url: { value: url, label: 'MCP 地址' },
      token: { value: token, label: 'MCP token' },
      agentPrompt: { value: agentPrompt, label: 'Agent 配置提示词' },
    }[target];
    if (!value) return;
    setError('');
    try {
      await copyText(value);
      notify?.(`${label}已复制`);
    } catch (error) {
      setError((error as Error).message);
    }
  }

  return { url, issuedAt, token, agentPrompt, pending, error, update, copy };
}
