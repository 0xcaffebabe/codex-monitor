import { ArrowDown, CheckCircle2, Folder, GitMerge, LoaderCircle, Monitor, Search, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef } from 'react';
import { relative } from '../../shared/format';
import { Status } from '../../shared/ui/Status';
import type { Session } from '../../types';
import { useMainNodeMerge } from './useMainNodeMerge';

const deliveryStatus = {
  pending: '管理归属已更新，正在提交交接消息…',
  queued: '接手成功。交接消息已排队，当前轮次结束后发送。',
  succeeded: '接手成功。交接记录和任务已发送到当前主会话。',
  failed: '管理归属已更新。交接消息发送失败，可重试发送。',
  unknown: '管理归属已更新。交接消息结果待核对，请查看接收会话和原回执。',
};

export function MainNodeMergeDialog({
  revision, recipient, workspaceName, onClose, onCommitted, sourceLink, onOpenSource,
}: {
  revision: string;
  recipient: Pick<Session, 'id' | 'title' | 'project'>;
  workspaceName: string;
  onClose: () => void;
  onCommitted: () => void;
  sourceLink: (id: string) => string;
  onOpenSource: (id: string) => void;
}) {
  const model = useMainNodeMerge(revision, recipient.id, onCommitted);
  const { selection, receipt, busy, restoring, loading, results, error, readError } = model;
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const confirmation = useRef<HTMLHeadingElement>(null);
  const heading = useId();
  const choosing = !selection && !receipt;
  const state = receipt?.delivery.state;
  const selectedTitle = selection?.candidate.title ?? receipt?.sourceId;

  useLayoutEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    if (restoring) return;
    if (!choosing) confirmation.current?.focus();
    else if (!window.matchMedia('(max-width: 760px)').matches) search.current?.focus();
  }, [choosing, restoring, state]);

  return (
    <dialog
      ref={dialog}
      className="control-dialog session-reference-dialog main-node-merge-dialog"
      aria-labelledby={heading}
      onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (busy || event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right ||
            event.clientY < box.top || event.clientY > box.bottom) onClose();
      }}
    >
      <header>
        <GitMerge size={20} aria-hidden="true" />
        <h2 id={heading}>接手主会话</h2>
        <button type="button" className="icon-button" aria-label="关闭接手主会话" disabled={busy} onClick={onClose}>
          <X size={18} />
        </button>
      </header>

      {choosing ? (
        <>
          <p className="control-hint">由当前主会话「{recipient.title}」接手所选主会话的任务。</p>
          <div className="session-reference-filters">
            <div className="search-box">
              <Search size={16} aria-hidden="true" />
              <input ref={search} aria-label="搜索可接手的主会话" placeholder="搜索标题、首条消息或会话 ID…"
                maxLength={200} value={model.query} onChange={(event) => model.search(event.target.value)} />
            </div>
            <div className="session-reference-meta">
              <span><Monitor size={12} aria-hidden="true" />{workspaceName}</span>
              <span><Folder size={12} aria-hidden="true" />{recipient.project}</span>
            </div>
          </div>
          {readError && (
            <p className="control-error" role="alert">
              {readError} <button type="button" className="secondary" onClick={model.retryRead}>重试</button>
            </p>
          )}
          <div className="session-reference-results" aria-busy={restoring || loading}>
            {results?.candidates.length ? (
              <ul aria-label="可接手的主会话">
                {results.candidates.map((candidate) => (
                  <li key={candidate.id} className="session-reference-result">
                    <div className="session-reference-row">
                      <GitMerge size={17} aria-hidden="true" />
                      <span className="session-reference-info">
                        <strong title={candidate.title}>{candidate.title}</strong>
                        <small title={candidate.preview}>{candidate.preview || candidate.id}</small>
                        <span className="session-reference-meta">
                          <small>{relative(candidate.updatedAt)}</small>
                          {candidate.archived && <small>已归档</small>}
                        </span>
                      </span>
                    </div>
                    <div className="session-reference-state">
                      <button type="button" className="secondary session-reference-takeover"
                        aria-label={'接手主会话 ' + candidate.title} disabled={loading}
                        onClick={() => model.select(candidate)}>接手</button>
                      <Status status={candidate.hasPendingApproval ? 'pending-approval' : candidate.status} />
                    </div>
                  </li>
                ))}
              </ul>
            ) : !readError && (
              <p className="session-reference-empty" role="status">
                {restoring || loading
                  ? <><LoaderCircle className="spin" size={16} aria-hidden="true" />正在读取主会话…</>
                  : '没有找到可接手的主会话'}
              </p>
            )}
          </div>
          <footer>
            <span>包含已归档的来源会话</span>
            {results?.nextOffset != null &&
              <button type="button" className="secondary" disabled={loading} onClick={model.more}>加载更多</button>}
          </footer>
        </>
      ) : (
        <>
          <div className="session-reference-results main-node-merge-summary">
            <h3 ref={confirmation} tabIndex={-1}>{receipt ? '交接回执' : '确认接手'}</h3>
            <dl>
              <div><dt>来源主会话</dt><dd>{selectedTitle}</dd></div>
              <ArrowDown size={16} aria-hidden="true" />
              <div><dt>接收主会话</dt><dd>{recipient.title}</dd></div>
            </dl>
            {!receipt && <p className="control-hint">来源的子会话与待跟进任务将归入当前主会话。已有会话继续运行。系统会将来源记录和交接任务发送到接收方。</p>}
            {busy && (
              <p role="status"><LoaderCircle className="spin" size={16} aria-hidden="true" />正在准备交接记录…</p>
            )}
            {receipt && state && (
              <>
                <p role={state === 'failed' || state === 'unknown' ? 'alert' : 'status'}>
                  {state === 'pending' && <LoaderCircle className="spin" size={16} aria-hidden="true" />}
                  {(state === 'queued' || state === 'succeeded') && <CheckCircle2 size={16} aria-hidden="true" />}
                  {deliveryStatus[state]}
                </p>
                {receipt.delivery.error && <p className="control-error">{receipt.delivery.error}</p>}
                <small>消息请求 {receipt.delivery.requestId}</small>
                <a href={sourceLink(receipt.sourceId)} onClick={(event) => {
                  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  onClose();
                  onOpenSource(receipt.sourceId);
                }}>查看来源历史</a>
              </>
            )}
            {error && <p className="control-error" role="alert">{error}</p>}
          </div>
          <footer>
            <button type="button" className="secondary" disabled={busy} onClick={model.back}>
              {receipt ? '选择其他主会话' : '返回选择'}
            </button>
            {state === 'failed' || !receipt ? (
              <button type="button" className="primary" disabled={busy} onClick={() => void model.submit()}>
                {receipt ? '重试发送' : error ? '重试接手' : '确认接手'}
              </button>
            ) : <button type="button" className="primary" onClick={onClose}>完成</button>}
          </footer>
        </>
      )}
    </dialog>
  );
}
