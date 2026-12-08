import { KeyRound } from 'lucide-react';
import { useId } from 'react';
import { useMcpSettings } from './useMcpSettings';

export function McpSettings({ notify }: { notify?: (message: string) => void }) {
  const titleId = useId();
  const { url, issuedAt, token, pending, error, update, copy } = useMcpSettings(notify);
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
        持有 token 的调用方可读取会话、创建会话和追加消息。重新生成会使旧 token 失效。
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
          <p className="help">请复制并保存 token。关闭设置后，页面将只显示启用状态。</p>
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
        </>
      )}
    </section>
  );
}
