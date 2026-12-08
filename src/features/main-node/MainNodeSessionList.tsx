import { ChevronDown, LayoutGrid, LoaderCircle, Radio, Search, TriangleAlert } from 'lucide-react';
import { Fragment, useEffect, useId, type MouseEvent, type RefObject } from 'react';
import type { MainNodeSession } from '../../control-types';
import { relative } from '../../shared/format';
import { Status } from '../../shared/ui/Status';
import { SessionSearch } from '../workspace/SessionSearch';
import { ExecutionCount, sessionExecutionCount } from './ExecutionCount';
import type { useMainNodeSessionList } from './useMainNodeSessionList';

const filters = [
  ['all', '全部'],
  ['running', '进行中'],
  ['archived', '已归档'],
] as const;

export function MainNodeSessionList({
  searchRef,
  list,
  online,
  selected,
  link,
  onFollow,
  onOpenOverview,
  table,
}: {
  searchRef: RefObject<HTMLInputElement | null>;
  list: ReturnType<typeof useMainNodeSessionList>;
  online: boolean;
  selected?: string;
  link: (id: string) => string;
  onFollow: (event: MouseEvent<HTMLAnchorElement>, url: string) => void;
  onOpenOverview?: () => void;
  table?: { openFor?: string; onOpenChildren: (session: MainNodeSession) => void };
}) {
  const {
    rows,
    total,
    search,
    query,
    setSearch,
    filter,
    setFilter,
    busy,
    error,
    cached,
    loadList,
  } = list;
  const listId = useId();
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      const input = searchRef.current;
      if (event.defaultPrevented || event.isComposing || !input?.getClientRects().length) return;
      if (event.key === 'Escape' && event.target === input && input.value) {
        event.preventDefault();
        setSearch('');
      }
      if (event.key !== '/' || event.ctrlKey || event.altKey || event.metaKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const dialog = input.closest('dialog[open]');
      if (target?.closest('input, textarea, select, [contenteditable]')) return;
      if (
        dialog
          ? target?.closest('dialog[open]') !== dialog
          : document.querySelector('dialog[open], [aria-modal="true"]')
      )
        return;
      event.preventDefault();
      input.focus();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [searchRef, setSearch]);

  const totalLabel = total === undefined ? '—' : `${total.toLocaleString('zh-CN')} 条`;
  const hasMore = total !== undefined && rows.length < total;
  const emptyMessage =
    !online && !cached
      ? '节点连接后将读取此范围的会话。'
      : query
        ? '没有找到匹配的主会话。'
        : filter === 'running'
          ? '暂时没有正在进行的主会话。'
          : filter === 'archived'
            ? '此项目暂无已归档的主会话。'
            : '此项目暂无主会话。';
  const entries = rows.map(({ session, heading }) => {
    const href = link(session.id);
    const title = session.title || '未命名会话';
    const titleId = `${listId}-${session.id}-title`;
    const metaId = `${titleId}-meta`;
    const countId = `${titleId}-executions`;
    const count = sessionExecutionCount(session, online, cached);
    const updatedAt = session.updatedAt > 0 ? new Date(session.updatedAt) : undefined;
    const pendingApproval = online && session.hasPendingApproval;
    const status = (
      <>
        <Status status={pendingApproval ? 'pending-approval' : session.status} />
        {pendingApproval && session.executionActivity?.running && <Status status="running" />}
        {session.archived && <span className="main-node-archived">已归档</span>}
      </>
    );
    const updated = updatedAt && (
      <time dateTime={updatedAt.toISOString()} title={updatedAt.toLocaleString('zh-CN')}>
        {relative(session.updatedAt)}
      </time>
    );
    const sessionLink = {
      href,
      'aria-current': session.id === selected ? ('page' as const) : undefined,
      onClick: (event: MouseEvent<HTMLAnchorElement>) => onFollow(event, href),
    };
    if (table) {
      return (
        <tr key={session.id}>
          <th scope="row">
            <a className="main-node-overview-title" title={title} {...sessionLink}>
              <span>{title}</span>
            </a>
          </th>
          <td>
            <div className="main-node-overview-status">{status}</div>
          </td>
          <td>{updated ?? '—'}</td>
          <td>
            <button
              type="button"
              className="main-node-children-trigger"
              aria-haspopup="dialog"
              aria-expanded={table.openFor === session.id}
              aria-describedby={countId}
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                table.onOpenChildren(session);
              }}
            >
              子会话
              <ExecutionCount {...count} descriptionId={countId} />
            </button>
          </td>
        </tr>
      );
    }
    return (
      <Fragment key={session.id}>
        {heading && (
          <h3 className="group-label main-node-group">
            {heading}
            {heading === '正在进行' && <Radio size={13} aria-hidden="true" />}
          </h3>
        )}
        <a
          className="main-node-session-link"
          aria-labelledby={titleId}
          aria-describedby={`${metaId} ${countId}`}
          {...sessionLink}
        >
          <span className="main-node-session-title">
            <strong id={titleId} title={title}>
              {title}
            </strong>
            <ExecutionCount {...count} descriptionId={countId} icon />
          </span>
          <span id={metaId} className="main-node-session-meta">
            {status}
            {updated}
          </span>
        </a>
      </Fragment>
    );
  });
  return (
    <section
      id={table ? undefined : 'workspace-sessions'}
      className="session-panel main-node-sessions"
      aria-label="主会话列表"
    >
      <header className="main-node-list-controls">
        <div className="list-heading main-node-list-heading">
          <h2>主会话</h2>
          <span className="count" aria-live="polite" aria-atomic="true">
            {totalLabel}
          </span>
          {onOpenOverview && (
            <button
              type="button"
              className="running-overview-trigger"
              title="任务全览"
              aria-haspopup="dialog"
              onClick={onOpenOverview}
            >
              <LayoutGrid size={15} aria-hidden="true" />
              全览
            </button>
          )}
        </div>
        <SessionSearch
          inputRef={searchRef}
          label="搜索主会话"
          value={search}
          onChange={setSearch}
        />
        <div className="filter-row main-node-list-filters" role="group" aria-label="主会话状态筛选">
          <div className="filter-tabs">
            {filters.map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={filter === value ? 'active' : undefined}
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </header>
      {(error || cached) && (
        <div className="main-node-list-feedback" role={error ? 'alert' : 'status'}>
          <TriangleAlert size={14} aria-hidden="true" />
          <span>
            {error && '暂时无法读取主会话。'}
            {cached && '显示上次读取的结果。'}
          </span>
          {error && (
            <button className="secondary" type="button" onClick={() => void loadList(false, true)}>
              重试
            </button>
          )}
        </div>
      )}
      <div className="session-list">
        {!rows.length &&
          (busy ? (
            <p className="main-node-list-message" role="status">
              <LoaderCircle size={16} className="spin" aria-hidden="true" /> 正在读取主会话…
            </p>
          ) : (
            !error && (
              <p className="main-node-list-message" role="status">
                {query && <Search size={16} aria-hidden="true" />}
                {emptyMessage}
              </p>
            )
          ))}
        {table ? (
          <table className="main-node-overview-table" aria-label="主会话表格">
            <thead>
              <tr>
                <th scope="col">主会话标题</th>
                <th scope="col">状态</th>
                <th scope="col">更新时间</th>
                <th scope="col">子会话</th>
              </tr>
            </thead>
            <tbody>{entries}</tbody>
          </table>
        ) : (
          entries
        )}
        {hasMore && (
          <div className="main-node-list-pagination">
            {online && !cached && !error && (
              <button
                className="load-more"
                type="button"
                disabled={busy}
                onClick={() => void loadList(true)}
              >
                {busy ? '正在加载…' : '加载更多会话'}
                <ChevronDown size={15} aria-hidden="true" />
              </button>
            )}
            <span>
              已加载 {rows.length} / {total} 条
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
