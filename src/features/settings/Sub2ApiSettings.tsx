import { Plug } from 'lucide-react';
import { useId, type FormEvent } from 'react';
import { useSub2ApiSettings, type Sub2ApiSettingsOptions } from './useSub2ApiSettings';

export function Sub2ApiSettings(options: Sub2ApiSettingsOptions) {
  const titleId = useId();
  const {
    endpoints,
    selected,
    select,
    name,
    setName,
    baseUrl,
    setBaseUrl,
    adminKey,
    setAdminKey,
    pending,
    error,
    update,
    dirty,
  } = useSub2ApiSettings(options);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void update('save');
  };
  return (
    <section aria-labelledby={titleId}>
      <h3 id={titleId}>
        <Plug size={16} />
        Sub2API <span>{endpoints.length ? `已配置 ${endpoints.length} 个端点` : '未配置'}</span>
      </h3>
      {error && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}
      <form onSubmit={submit}>
        <fieldset className="sub2api-fields" disabled={!!pending}>
          {endpoints.length > 0 && (
            <div className="sub2api-endpoint-settings">
              <label>
                管理 Sub2API 端点
                <select value={selected?.id ?? ''} onChange={(event) => select(event.target.value)}>
                  {!selected && <option value="">新端点</option>}
                  {endpoints.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="secondary"
                onClick={() => select('')}
                disabled={!selected}
              >
                添加端点
              </button>
            </div>
          )}
          <label>
            端点名称
            <input
              required
              maxLength={80}
              value={name}
              placeholder="例如：开发环境"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label>
            Sub2API 站点地址
            <input
              type="url"
              required
              maxLength={2048}
              value={baseUrl}
              placeholder="https://relay.example.com"
              autoComplete="off"
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </label>
          <label>
            管理员 Key
            <input
              type="password"
              required={!selected}
              maxLength={512}
              value={adminKey}
              autoComplete="new-password"
              placeholder={selected ? '同一站点地址留空保留' : ''}
              onChange={(event) => setAdminKey(event.target.value)}
            />
          </label>
          <div className="sub2api-settings-actions">
            <button className="primary" disabled={!dirty}>
              {pending === 'save' ? '正在保存…' : '保存 Sub2API 配置'}
            </button>
            {selected && (
              <button type="button" className="secondary" onClick={() => void update('remove')}>
                {pending === 'remove' ? '正在移除…' : '移除配置'}
              </button>
            )}
          </div>
        </fieldset>
      </form>
    </section>
  );
}
