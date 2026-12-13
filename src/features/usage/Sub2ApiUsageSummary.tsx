import { ChevronDown, Gauge, TriangleAlert } from 'lucide-react';
import { useId } from 'react';
import { Popover } from '../../shared/ui/Popover';
import { sub2ApiWindowLabels, type Sub2ApiSummary } from '../../sub2api-types';
import {
  sub2ApiCollectionMessage,
  sub2ApiPercent,
  sub2ApiResetCountdown,
  sub2ApiTimestamp,
} from './sub2api-format';
import { useSub2ApiSummary } from './useSub2ApiUsage';

const label = 'Sub2API 用量';
const windows = ['fiveHour', 'sevenDay'] as const;

function accountName(account: Sub2ApiSummary['accounts'][number]) {
  return account.name.trim() || `#${account.id}`;
}

export function Sub2ApiUsageSummary({ revision, userId }: { revision: number; userId: string }) {
  const group = useId();
  const { data, now, error, reread, selected, selectAccount, saveFailed } = useSub2ApiSummary(
    revision,
    userId,
  );
  if ((!data && !error) || data?.endpoints.length === 0) return null;
  const current = selected ?? data?.highest;
  const endpointNames = new Map(data?.endpoints.map(({ id, name }) => [id, name]));
  const selectedLabel = selected
    ? `${endpointNames.get(selected.endpointId)} · ${accountName(selected)}`
    : null;
  const source = selected
    ? `${selectedLabel}（${selected.platform} · #${selected.id}）`
    : '各窗口最高使用率';
  const showWindows = !!current && !!data?.endpoints.some(({ collectedAt }) => collectedAt);
  const failed = !!error || !!data?.endpoints.some(({ collectionError }) => collectionError);
  const status = failed ? '采集异常' : '待采集';
  const readings = showWindows
    ? windows.map((key) => {
        const reset = sub2ApiResetCountdown(current.resetAtMs?.[key], now);
        const percent = sub2ApiPercent(current[key], '–');
        return {
          key,
          percent,
          reset,
          description: `${sub2ApiWindowLabels[key]} ${percent}，距重置 ${reset}`,
        };
      })
    : null;
  const description = readings
    ? `${source}。${readings.map((reading) => reading.description).join('；')}${failed ? '，采集异常' : ''}`
    : status;

  return (
    <div className="sub2api-summary">
      <Popover
        label={label}
        displayLabel=""
        description={description}
        className="sub2api-summary-trigger"
        panelClassName="sub2api-summary-panel"
        placement="auto"
        onOpen={reread}
        icon={<Gauge size={16} className="sub2api-summary-icon" aria-hidden="true" />}
        suffix={
          <>
            <span className="sub2api-summary-content">
              <span className="sub2api-summary-label">
                <b className="sub2api-summary-brand">Sub2API</b>
                {selected ? (
                  <span className="sub2api-summary-account">{selectedLabel}</span>
                ) : (data?.accounts.length ?? 0) > 0 ? (
                  <span>最高</span>
                ) : null}
              </span>
              {readings ? (
                <span className="sub2api-summary-windows">
                  {readings.map(({ key, percent, reset }) => (
                    <span key={key}>
                      <span className="sub2api-short-period">
                        {key === 'fiveHour' ? '5h' : '7d'}
                      </span>
                      <span className="sub2api-period">{sub2ApiWindowLabels[key]}</span>{' '}
                      <b>{percent}</b>
                      <small className="sub2api-reset">{reset}</small>
                    </span>
                  ))}
                </span>
              ) : (
                <span>{status}</span>
              )}
            </span>
            {failed ? (
              <TriangleAlert size={14} className="sub2api-summary-warning" aria-hidden="true" />
            ) : (
              <ChevronDown size={13} className="sub2api-summary-chevron" aria-hidden="true" />
            )}
          </>
        }
      >
        {(_close, open) =>
          open && (
            <div className="sub2api-summary-body">
              {error && (
                <p className="sub2api-summary-warning" role="status">
                  {error}
                </p>
              )}
              {!!data?.endpoints.length && (
                <ul className="sub2api-endpoint-status" aria-label="端点采集状态">
                  {data.endpoints.map((endpoint) => {
                    const message = sub2ApiCollectionMessage(endpoint);
                    return (
                      <li key={endpoint.id}>
                        <div>
                          <strong>{endpoint.name}</strong>
                          {endpoint.collectedAt && (
                            <span>
                              最近采集{' '}
                              <time dateTime={endpoint.collectedAt}>
                                {sub2ApiTimestamp(endpoint.collectedAt)}
                              </time>
                            </span>
                          )}
                        </div>
                        {message && (
                          <p
                            className={
                              endpoint.collectionError ? 'sub2api-summary-warning' : 'muted'
                            }
                            role="status"
                          >
                            {message}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {saveFailed && <p role="status">浏览器无法保存选择，仅当前页面生效。</p>}
              {data && data.accounts.length > 0 ? (
                <table className="sub2api-table sub2api-summary-table" aria-label="各订阅账号用量">
                  <thead>
                    <tr>
                      <th scope="col">顶栏显示</th>
                      <th scope="col">{sub2ApiWindowLabels.fiveHour}</th>
                      <th scope="col">{sub2ApiWindowLabels.sevenDay}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[null, ...data.accounts].map((account) => {
                      const usage = account ?? data.highest;
                      const select = () => selectAccount(account);
                      return (
                        <tr
                          key={account ? `${account.endpointId}:${account.id}` : 'highest'}
                          onClick={(event) => {
                            if (event.target instanceof Element && !event.target.closest('label'))
                              select();
                          }}
                        >
                          <td>
                            <label>
                              <input
                                type="radio"
                                name={group}
                                checked={(selected ?? null) === account}
                                onChange={select}
                              />
                              <span>
                                <strong>{account ? accountName(account) : '最高'}</strong>
                                {account ? (
                                  <small>
                                    {endpointNames.get(account.endpointId)} · {account.platform} · #
                                    {account.id}
                                  </small>
                                ) : (
                                  <small>并列取最早重置</small>
                                )}
                                {account?.quotaUnavailable && <small>额度暂不可用</small>}
                              </span>
                            </label>
                          </td>
                          {windows.map((key) => (
                            <td key={key}>
                              <span>{sub2ApiPercent(usage[key], '–')}</span>
                              <small className="sub2api-reset">
                                {sub2ApiResetCountdown(usage.resetAtMs?.[key], now)}
                              </small>
                              {!account && data.endpoints.length > 1 && (
                                <small>
                                  {endpointNames.get(data.highestEndpointIds[key] ?? '')}
                                </small>
                              )}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                showWindows && <p className="muted">暂无订阅账号</p>
              )}
            </div>
          )
        }
      </Popover>
    </div>
  );
}
