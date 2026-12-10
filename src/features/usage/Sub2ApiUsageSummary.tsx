import { ChevronDown, Gauge, TriangleAlert } from 'lucide-react';
import { Popover } from '../../shared/ui/Popover';
import { sub2ApiWindowLabels } from '../../sub2api-types';
import { sub2ApiCollectionMessage, sub2ApiPercent, sub2ApiTimestamp } from './sub2api-format';
import { useSub2ApiSummary } from './useSub2ApiUsage';

const label = 'Sub2API 用量';

export function Sub2ApiUsageSummary({ revision }: { revision: number }) {
  const { data, error, reread } = useSub2ApiSummary(revision);
  if ((!data && !error) || data?.configured === false) return null;
  const { fiveHour, sevenDay } = data?.highest ?? { fiveHour: null, sevenDay: null };
  const highest = (data?.accounts.length ?? 0) > 1;
  const showWindows = !!data?.collectedAt;
  const failed = !!(data?.collectionError || error);
  const message = error || (data && sub2ApiCollectionMessage(data));
  const status = failed ? '采集异常' : '待采集';
  const description = showWindows
    ? `${highest ? '各窗口最高使用率。' : ''}${sub2ApiWindowLabels.fiveHour} ${sub2ApiPercent(fiveHour)}，${sub2ApiWindowLabels.sevenDay} ${sub2ApiPercent(sevenDay)}${failed ? '，采集异常' : ''}`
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
                {highest && <span>最高</span>}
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
              {data && data.accounts.length > 0 ? (
                <table className="sub2api-table sub2api-summary-table" aria-label="各订阅账号用量">
                  <thead>
                    <tr>
                      <th scope="col">订阅账号</th>
                      <th scope="col">{sub2ApiWindowLabels.fiveHour}</th>
                      <th scope="col">{sub2ApiWindowLabels.sevenDay}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.accounts.map((account) => (
                      <tr key={account.id}>
                        <td>
                          <strong>{account.name}</strong>
                          <small>
                            {account.platform} · #{account.id}
                          </small>
                          {account.quotaUnavailable && <small>额度暂不可用</small>}
                        </td>
                        <td>{sub2ApiPercent(account.fiveHour, '–')}</td>
                        <td>{sub2ApiPercent(account.sevenDay, '–')}</td>
                      </tr>
                    ))}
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
