import { ArrowLeft, ArrowRight, RefreshCw, Search } from 'lucide-react';
import { useId, useState } from 'react';
import type {
  Sub2ApiAccountType,
  Sub2ApiCredits,
  Sub2ApiKeyUsage,
  Sub2ApiSubscriptionAccount,
} from '../../sub2api-types';
import { Sub2ApiSettings as Sub2ApiSettingsForm } from '../settings/Sub2ApiSettings';
import { integer, money } from './format';
import { sub2ApiCollectionMessage, sub2ApiPercent, sub2ApiTimestamp } from './sub2api-format';
import { Sub2ApiCallFilters, Sub2ApiCallRecords } from './Sub2ApiCallRecords';
import { useSub2ApiUsage, type Sub2ApiView } from './useSub2ApiUsage';

const emptyMessage: Record<Sub2ApiView, string> = {
  accounts: '未找到订阅账号',
  keys: '所选区间未找到有调用记录的 Key',
  calls: '所选条件下暂无调用记录',
};

const tokenCount = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 2,
});

function creditBalance(credits: Sub2ApiCredits | null) {
  if (!credits) return '暂无点数数据';
  if (credits.unlimited) return '不限量';
  if (credits.balance !== null) return `${credits.balance} 点`;
  return credits.hasCredits ? '点数余额未知' : '无可用点数';
}

function AccountDetails({ platform, details: data, detailsError }: Sub2ApiSubscriptionAccount) {
  const error = detailsError && (
    <span className="sub2api-credits" role="alert">
      {data && '沿用上次采集的账号详情。'}
      {detailsError}
    </span>
  );
  if (!data && error) return error;
  const resetCredits = data?.resetCredits;
  let resetLabel = '暂无重置卡数据';
  if (resetCredits) {
    const available = integer(resetCredits.available);
    resetLabel =
      resetCredits.remaining === null
        ? `重置卡可用 ${available} 次`
        : `重置卡剩余 ${integer(resetCredits.remaining)} 次 · 当前可用 ${available} 次`;
  }
  const resetStatus = (
    <span role="status" aria-label="重置卡">
      {resetLabel}
    </span>
  );
  const expirations = resetCredits?.expirations ?? [];
  return (
    <>
      {platform === 'openai' && (
        <span className="sub2api-credits" role="status" aria-label="点数余额">
          {creditBalance(data?.credits ?? null)}
        </span>
      )}
      {expirations.length > 0 ? (
        <details className="sub2api-credits sub2api-reset-details">
          <summary>{resetStatus}</summary>
          <ul aria-label="重置卡过期时间">
            {expirations.map((expiresAt, index) => (
              <li key={index}>
                <time dateTime={expiresAt}>{sub2ApiTimestamp(expiresAt, true)}</time> 过期
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <div className="sub2api-credits">{resetStatus}</div>
      )}
      {error}
    </>
  );
}

function AccountRows({
  items,
  accountType,
}: {
  items: Sub2ApiSubscriptionAccount[];
  accountType: Sub2ApiAccountType;
}) {
  const stateLabels: Record<string, string> = {
    active: '正常',
    inactive: '停用',
    disabled: '停用',
    error: '异常',
  };
  return items.map((account) => (
    <tr key={account.id}>
      <td>
        <strong>{account.name}</strong>
        <small>
          {account.platform} · #{account.id} · {stateLabels[account.status] ?? account.status}
        </small>
        {(account.platform === 'openai' ||
          (account.platform === 'anthropic' && accountType === 'oauth')) && (
          <AccountDetails {...account} />
        )}
      </td>
      <td>
        <div className="sub2api-quotas">
          {account.quotas.map((quota) => {
            const reset = sub2ApiTimestamp(quota.resetsAt);
            const { requests, tokens } = quota;
            return (
              <div className="sub2api-quota" key={quota.label}>
                <span>{quota.label}</span>
                <b>{sub2ApiPercent(quota.usedPercent)}</b>
                {quota.usedPercent !== null && (
                  <progress
                    aria-label={`${quota.label}已用比例`}
                    max={100}
                    value={Math.min(100, Math.max(0, quota.usedPercent))}
                  />
                )}
                {reset && <small>{reset} 重置</small>}
                {(requests !== null || tokens !== null) && (
                  <small title={tokens === null ? undefined : `${integer(tokens)} Token`}>
                    {[
                      requests === null ? null : `${integer(requests)} 次`,
                      tokens === null ? null : `${tokenCount.format(tokens)} Token`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                )}
              </div>
            );
          })}
          {account.quotaUnavailable && (
            <span className="muted">
              {account.quotas.length ? '部分额度暂不可用' : '额度暂不可用'}
            </span>
          )}
          {!account.quotaUnavailable && !account.quotas.length && (
            <span className="muted">暂无额度快照</span>
          )}
        </div>
      </td>
      <td>{sub2ApiTimestamp(account.updatedAt) ?? '-'}</td>
    </tr>
  ));
}

function KeyRows({ items }: { items: Sub2ApiKeyUsage[] }) {
  return items.map((key) => (
    <tr key={key.id}>
      <td>
        <strong>{key.name || `#${key.id}`}</strong>
        {key.name && <small>#{key.id}</small>}
      </td>
      <td>{integer(key.requests)}</td>
      <td title={integer(key.tokens)}>{tokenCount.format(key.tokens)}</td>
      <td className="usage-cost">{key.actualCost === null ? '-' : money(key.actualCost, 4)}</td>
    </tr>
  ));
}

export function Sub2ApiUsage({
  id,
  revision = 0,
  openSettings,
}: {
  id?: string;
  revision?: number;
  openSettings?: () => void;
}) {
  const titleId = useId();
  const [configuring, setConfiguring] = useState(false);
  const {
    view,
    page,
    draftSearch,
    setDraftSearch,
    accountType,
    days,
    callFilters,
    settings,
    endpoints,
    endpoint,
    selectEndpoint,
    accounts,
    keys,
    calls,
    result,
    busy,
    error,
    nextPage,
    show,
    refresh,
    configurationChanged,
    submitSearch,
    selectAccountType,
    selectDays,
    applyCallFilters,
    previous,
    next,
  } = useSub2ApiUsage(revision);
  const configured = !!endpoint;
  const manage = openSettings ?? (() => setConfiguring((value) => !value));
  const snapshot = accounts.data;
  const collectionMessage = snapshot && sub2ApiCollectionMessage(snapshot);

  return (
    <section
      id={id}
      className="usage-card sub2api-usage"
      aria-labelledby={titleId}
      aria-busy={busy}
    >
      <div className="usage-section-heading sub2api-heading">
        <div>
          <h2 id={titleId}>Sub2API 用量</h2>
          {snapshot?.collectedAt && (
            <small className="sub2api-collected-at">
              最近采集{' '}
              <time dateTime={snapshot.collectedAt}>{sub2ApiTimestamp(snapshot.collectedAt)}</time>
            </small>
          )}
        </div>
        <div className="sub2api-heading-actions">
          {configured && (
            <button type="button" className="secondary" onClick={manage}>
              {configuring ? '收起端点设置' : '管理端点'}
            </button>
          )}
          {(configured || error) && (
            <button
              className="icon-button"
              title="刷新 Sub2API 用量"
              aria-label="刷新 Sub2API 用量"
              disabled={busy}
              onClick={() => void refresh()}
            >
              <RefreshCw size={16} className={busy ? 'spin' : ''} />
            </button>
          )}
        </div>
      </div>
      {error && (
        <div className="alert error sub2api-message" role="alert">
          {error}
        </div>
      )}
      {configuring && (
        <div className="sub2api-message">
          <Sub2ApiSettingsForm
            onChange={() => {
              setConfiguring(false);
              configurationChanged();
            }}
          />
        </div>
      )}
      {!configured && !configuring && !error && (
        <div className="sub2api-message">
          {settings.busy ? (
            <span role="status">正在读取 Sub2API 配置…</span>
          ) : (
            <button type="button" className="secondary" onClick={manage}>
              配置 Sub2API
            </button>
          )}
        </div>
      )}
      {configured && (
        <>
          <label className="sub2api-endpoint-choice">
            Sub2API 端点
            <select value={endpoint.id} onChange={(event) => selectEndpoint(event.target.value)}>
              {endpoints.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <div className="sub2api-toolbar">
            <div className="sub2api-views" role="group" aria-label="Sub2API 用量视图">
              <button
                type="button"
                aria-pressed={view === 'accounts'}
                onClick={() => show('accounts')}
              >
                订阅账号
              </button>
              <button type="button" aria-pressed={view === 'keys'} onClick={() => show('keys')}>
                API Key
              </button>
              <button type="button" aria-pressed={view === 'calls'} onClick={() => show('calls')}>
                调用记录
              </button>
            </div>
            {view !== 'calls' && (
              <form
                className="sub2api-filters"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitSearch();
                }}
              >
                {view === 'accounts' ? (
                  <select
                    aria-label="订阅账号类型"
                    value={accountType}
                    onChange={(event) =>
                      selectAccountType(event.target.value as Sub2ApiAccountType)
                    }
                  >
                    <option value="oauth">OAuth</option>
                    <option value="setup-token">Setup Token</option>
                  </select>
                ) : (
                  <select
                    aria-label="Sub2API Key 统计时间范围"
                    value={days}
                    onChange={(event) => selectDays(event.target.value)}
                  >
                    <option value="1">今天</option>
                    <option value="7">近 7 天</option>
                    <option value="30">近 30 天</option>
                  </select>
                )}
                <input
                  type="search"
                  aria-label={view === 'accounts' ? '订阅账号名称' : 'Key 名称或 #ID'}
                  placeholder={view === 'accounts' ? '订阅账号名称' : 'Key 名称或 #ID'}
                  value={draftSearch}
                  maxLength={100}
                  onChange={(event) => setDraftSearch(event.target.value)}
                />
                <button
                  className="icon-button"
                  title="查询 Sub2API 用量"
                  aria-label="查询 Sub2API 用量"
                >
                  <Search size={16} />
                </button>
              </form>
            )}
          </div>
          {view === 'calls' && (
            <Sub2ApiCallFilters
              key={endpoint.id}
              filters={callFilters}
              onApply={applyCallFilters}
            />
          )}
          {collectionMessage && (
            <p
              className={
                snapshot?.collectionError
                  ? 'usage-warning sub2api-message'
                  : 'sub2api-message muted'
              }
              role="status"
            >
              {collectionMessage}
            </p>
          )}
          {result.data?.warning && (
            <p className="usage-warning sub2api-message" role="status">
              {result.data.warning}
            </p>
          )}
          {result.busy && (
            <p className="sub2api-message muted" role="status">
              {view === 'accounts' ? '正在读取用量快照…' : '正在查询 Sub2API…'}
            </p>
          )}
          {result.data &&
            !result.data.items.length &&
            (view !== 'accounts' || !!snapshot?.collectedAt) &&
            (view !== 'calls' || !result.data.warning) && (
              <p className="sub2api-message muted">{emptyMessage[view]}</p>
            )}
          {view === 'calls' && !!calls.data?.items.length && (
            <Sub2ApiCallRecords items={calls.data.items} />
          )}
          {view !== 'calls' && !!result.data?.items.length && (
            <div className="usage-table-scroll">
              <table
                className="sub2api-table"
                aria-label={view === 'accounts' ? '订阅账号用量' : 'API Key 用量'}
              >
                <thead>
                  {view === 'accounts' ? (
                    <tr>
                      <th scope="col">账号</th>
                      <th scope="col">额度已用</th>
                      <th scope="col">快照时间</th>
                    </tr>
                  ) : (
                    <tr>
                      <th scope="col">API Key</th>
                      <th scope="col">请求数</th>
                      <th scope="col">Token</th>
                      <th scope="col">实际扣费</th>
                    </tr>
                  )}
                </thead>
                <tbody>
                  {view === 'accounts' ? (
                    <AccountRows items={accounts.data?.items ?? []} accountType={accountType} />
                  ) : (
                    <KeyRows items={keys.data?.items ?? []} />
                  )}
                </tbody>
              </table>
            </div>
          )}
          {(page > 1 || nextPage) && (
            <div className="usage-pagination">
              <span>
                第 {page} 页
                {result.data && view !== 'calls' ? ` · ${integer(result.data.total)} 条` : ''}
              </span>
              <button
                className="icon-button"
                title="Sub2API 上一页"
                aria-label="Sub2API 上一页"
                disabled={page === 1 || busy}
                onClick={previous}
              >
                <ArrowLeft size={16} />
              </button>
              <button
                className="icon-button"
                title="Sub2API 下一页"
                aria-label="Sub2API 下一页"
                disabled={!nextPage || busy}
                onClick={next}
              >
                <ArrowRight size={16} />
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
