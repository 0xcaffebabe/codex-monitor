import { BellRing, Send } from 'lucide-react';
import type { NotificationDelivery } from '../../types';
import { useNotifications } from './useNotifications';
import { LarkStartTargets } from './LarkStartTargets';

const replyConnectionLabel = {
  idle: '未连接',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '正在重连',
  failed: '连接失败',
};

function deliveryStatus(delivery: NotificationDelivery) {
  if (delivery.status === 'pending') return delivery.attempts ? '等待重试' : '等待发送';
  return { sending: '发送中', sent: '已发送', failed: '发送失败', cancelled: '已取消' }[
    delivery.status
  ];
}

const deliveryKindLabel: Record<NotificationDelivery['kind'], string> = {
  test: '测试通知',
  'session.input_required': '需要回复',
  'session.completed': '会话完成',
  'session.failed': '会话失败',
};

export function Notifications({ notify }: { notify: (message: string) => void }) {
  const form = useNotifications(notify);
  return (
    <section className="notification-settings" aria-labelledby="notification-title">
      <h3 id="notification-title">
        <BellRing size={16} />
        飞书 / Lark 通知
      </h3>
      <p className="help">
        所有工作空间共用此私聊推送配置。轮次失败或需要答复时会发送通知。成功轮次按下方范围发送。启用后提醒新事件。
      </p>
      {form.error && (
        <div className="alert error" role="alert">
          {form.error}
        </div>
      )}
      {form.saved?.monitorError && (
        <div className="alert error" role="alert">
          {form.saved.monitorError}
        </div>
      )}
      {!form.saved && !form.error && (
        <p className="help" role="status">
          正在加载通知配置…
        </p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void form.save();
        }}
      >
        <fieldset className="notification-fields" disabled={!form.saved || !!form.pending}>
          <label className="notification-toggle">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(event) => form.setEnabled(event.target.checked)}
            />
            启用通知
          </label>
          <label>
            成功轮次通知
            <select
              value={form.completionMode}
              onChange={(event) =>
                form.setCompletionMode(event.target.value === 'all' ? 'all' : 'watched')
              }
            >
              <option value="watched">仅关注的会话</option>
              <option value="all">所有会话</option>
            </select>
          </label>
          <label>
            应用平台
            <select
              value={form.app.appRegion}
              onChange={(event) =>
                form.setApp({
                  ...form.app,
                  appRegion: event.target.value === 'feishu' ? 'feishu' : 'lark',
                })
              }
            >
              <option value="lark">Lark（国际版）</option>
              <option value="feishu">飞书（中国版）</option>
            </select>
          </label>
          <label>
            App ID
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              maxLength={104}
              value={form.app.appId}
              placeholder="cli_…"
              onChange={(event) => form.setApp({ ...form.app, appId: event.target.value })}
            />
          </label>
          <label>
            App Secret
            <input
              type="password"
              autoComplete="new-password"
              maxLength={256}
              value={form.app.appSecret}
              disabled={form.clearAppSecret}
              placeholder={
                form.saved?.appSecretConfigured ? '已配置，留空保留' : '应用凭证中的 App Secret'
              }
              onChange={(event) => form.setApp({ ...form.app, appSecret: event.target.value })}
            />
          </label>
          {form.saved?.appSecretConfigured && (
            <label className="notification-toggle">
              <input
                type="checkbox"
                checked={form.clearAppSecret}
                onChange={(event) => form.setClearAppSecret(event.target.checked)}
              />
              移除已保存的 App Secret
            </label>
          )}
          <label>
            私聊接收人的 Open ID
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              maxLength={5200}
              value={form.app.replyOpenIds}
              placeholder="ou_…，ou_…"
              onChange={(event) => form.setApp({ ...form.app, replyOpenIds: event.target.value })}
            />
          </label>
          {form.saved?.replyConnection && (
            <p className="help" role="status">
              飞书 / Lark 事件连接 · {replyConnectionLabel[form.saved.replyConnection]}
            </p>
          )}
          {form.app.replyOpenIds.trim() && (
            <LarkStartTargets value={form.larkStart} onChange={form.setLarkStart} />
          )}
          <label>
            监控台访问地址（可选）
            <input
              type="url"
              autoComplete="off"
              maxLength={2048}
              value={form.publicUrl}
              placeholder="https://codex.example.com/"
              onChange={(event) => form.setPublicUrl(event.target.value)}
            />
          </label>
          <p className="help">填写后，通知会附上会话链接。通知凭据仅保存在 Server。</p>
          <div className="notification-actions">
            <button className="primary" disabled={!form.dirty}>
              {form.pending === 'save' ? '正在保存…' : '保存通知配置'}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={form.dirty || !form.testConfigured}
              onClick={() => void form.sendTest()}
            >
              <Send size={13} />
              {form.pending === 'test' ? '正在发送…' : '发送测试通知'}
            </button>
          </div>
          {form.dirty && <p className="help">配置有未保存的修改，请先保存再发送测试通知。</p>}
        </fieldset>
      </form>
      <div className="notification-history" aria-label="最近通知记录">
        <h4>
          最近通知记录<span>最多显示 20 条</span>
        </h4>
        {!form.deliveries.length && <p className="help">暂无投递记录</p>}
        {form.deliveries.map((delivery) => (
          <div className="notification-delivery" key={delivery.id}>
            <div>
              <strong>{delivery.title}</strong>
              {delivery.workspaceName && <small>{delivery.workspaceName}</small>}
              <small>
                {deliveryKindLabel[delivery.kind]}{' '}
                · {new Date(delivery.createdAt).toLocaleString('zh-CN')} · 尝试 {delivery.attempts}{' '}
                次
              </small>
              {delivery.error && <small className="notification-error">{delivery.error}</small>}
              {delivery.larkReadStatus && <small>{delivery.larkReadStatus}</small>}
            </div>
            <span className={`notification-status ${delivery.status}`}>
              {deliveryStatus(delivery)}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
