import { ChevronDown, Gauge, TriangleAlert } from 'lucide-react';
import { useId } from 'react';
import { Popover } from '../../shared/ui/Popover';
import { sub2ApiWindowLabels, type Sub2ApiSummary } from '../../sub2api-types';
import { sub2ApiCollectionMessage, sub2ApiPercent, sub2ApiTimestamp } from './sub2api-format';
import { useSub2ApiSummary } from './useSub2ApiUsage';

const label = 'Sub2API 用量';

function accountName(account: Sub2ApiSummary['accounts'][number]) {
  return account.name.trim() || `#${account.id}`;
}

export function Sub2ApiUsageSummary({ revision, userId }: { revision: number; userId: string }) {
  const group = useId();
  const { data, error, reread, selected, selectAccount, saveFailed } = useSub2ApiSummary(
    revision,
    userId,
  );
  if ((!data && !error) || data?.configured === false) return null;
  const { fiveHour, sevenDay } = selected ?? data?.highest ?? { fiveHour: null, sevenDay: null };
  const source = selected
    ? `${accountName(selected)}（${selected.platform} · #${selected.id}）`
    : '各窗口最高使用率';
  const showWindows = !!data?.collectedAt;
  const failed = !!(data?.collectionError || error);
  const message = error || (data && sub2ApiCollectionMessage(data));
  const status = failed ? '采集异常' : '待采集';
  const description = showWindows
    ? `${source}。${sub2ApiWindowLabels.fiveHour} ${sub2ApiPercent(fiveHour)}，${sub2ApiWindowLabels.sevenDay} ${sub2ApiPercent(sevenDay)}${failed ? '，采集异常' : ''}`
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
                  <span className="sub2api-summary-account">{accountName(selected)}</span>
                ) : (data?.accounts.length ?? 0) > 0 ? (
                  <span>最高</span>
                ) : null}
              </span>
              {showWindows ? (
                <span className="sub2api-summary-windows">
                  <span>
                    {sub2ApiWindowLabels.fiveHour} <b>{sub2ApiPercent(fiveHour, '–')}</b>
                  </span>
                  <span>
                    {sub2ApiWindowLabels.sevenDay} <b>{sub2ApiPercent(sevenDay, '–')}</b>
                  </span>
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
              {data?.collectedAt && (
                <p className="sub2api-collected-at">
                  最近采集{' '}
                  <time dateTime={data.collectedAt}>{sub2ApiTimestamp(data.collectedAt)}</time>
                </p>
              )}
              {message && (
                <p className={failed ? 'sub2api-summary-warning' : 'muted'} role="status">
                  {message}
                </p>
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
                      const select = () => selectAccount(account?.id ?? null);
                      return (
                        <tr
                          key={account?.id ?? 'highest'}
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
                                checked={selected?.id === account?.id}
                                onChange={select}
                              />
                              <span>
                                <strong>{account ? accountName(account) : '最高'}</strong>
                                {account && (
                                  <small>
                                    {account.platform} · #{account.id}
                                  </small>
                                )}
                                {account?.quotaUnavailable && <small>额度暂不可用</small>}
                              </span>
                            </label>
                          </td>
                          <td>{sub2ApiPercent(usage.fiveHour, '–')}</td>
                          <td>{sub2ApiPercent(usage.sevenDay, '–')}</td>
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
