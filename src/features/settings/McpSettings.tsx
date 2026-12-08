import { KeyRound } from 'lucide-react';
import { useId } from 'react';
import { useMcpSettings } from './useMcpSettings';

export function McpSettings({ notify }: { notify?: (message: string) => void }) {
  const titleId = useId();
  const promptId = useId();
  const { url, issuedAt, token, agentPrompt, pending, error, update, copy } =
    useMcpSettings(notify);
  return (
    <section aria-labelledby={titleId}>
      <h3 id={titleId}>
        <KeyRound size={16} />
        MCP <span>{pending === 'load' ? '正在读取…' : issuedAt ? '已启用' : '未启用'}</span>
      </h3>
      {error && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}
      <div className="source-config">
        <code>{url}</code>
      </div>
      <p className="help">
        持有 token 的调用方可在各工作空间上传附件、控制会话和操作项目终端，也可更改部分服务端设置。重新生成会使旧 token 失效。
      </p>
      <div className="mcp-settings-actions">
        <button type="button" className="secondary" onClick={() => void copy('url')}>
          复制 MCP 地址
        </button>
        <button
          type="button"
          className="primary"
          disabled={!!pending}
          onClick={() => void update('issue')}
        >
          {pending === 'issue' ? '正在生成…' : issuedAt ? '重新生成 token' : '生成 token'}
        </button>
        {issuedAt && (
          <button
            type="button"
            className="secondary"
            disabled={!!pending}
            onClick={() => void update('revoke')}
          >
            {pending === 'revoke' ? '正在撤销…' : '撤销 token'}
          </button>
        )}
      </div>
      {token && (
        <>
          <p className="help">请在关闭设置前复制 token 或配置提示词。</p>
          <div className="mcp-settings-actions">
            <input
              aria-label="MCP token"
              autoComplete="off"
              spellCheck={false}
              readOnly
              value={token}
            />
            <button type="button" className="secondary" onClick={() => void copy('token')}>
              复制 token
            </button>
          </div>
          <div className="mcp-settings-prompt">
            <div className="mcp-settings-actions">
              <label htmlFor={promptId}>Agent 配置提示词</label>
              <button type="button" className="secondary" onClick={() => void copy('agentPrompt')}>
                复制提示词
              </button>
            </div>
            <textarea
              id={promptId}
              rows={6}
              autoComplete="off"
              spellCheck={false}
              readOnly
              value={agentPrompt}
            />
          </div>
        </>
      )}
    </section>
  );
}
