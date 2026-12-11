import { TriangleAlert } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { SessionFileLink } from '../../file-preview-types';
import { cx } from '../../shared/format';
import { markdownExcerpt } from '../../shared/ui/markdown-excerpt';
import { pendingStatus } from '../../shared/ui/Status';
import { useMediaQuery } from '../../shared/useMediaQuery';
import { MessageComposer, type MessageComposerHandle } from '../control/MessageComposer';
import { NewSessionComposer, type NewSessionOptions } from '../control/NewSessionComposer';
import { useSessionControl } from '../control/useSessionControl';
import { SessionBranchDialog } from '../git/GitBranchSelector';
import GitDiff from '../git/GitDiff';
import { DetailHeader, type DetailSummary } from './DetailHeader';
import { FilePreviewDialog } from './FilePreviewDialog';
import { MobileOutline } from './MobileOutline';
import { Outline } from './Outline';
import { Timeline } from './Timeline';
import { ProcessCleanup } from '../processes/ProcessCleanup';
import { useSessionActions } from './useSessionActions';
import { DetailProps, useTimeline } from './useTimeline';
import { ComputerUseTimeline } from './ComputerUseTimeline';
import type { AttentionRequest, AttentionSession, PendingSessionInteraction } from '../../attention-types';
import type { Session, User } from '../../types';
import { TurnResult } from './TurnResult';
import { useScreenWakeLock } from './useScreenWakeLock';
const ProjectTerminal = lazy(() => import('../terminal/ProjectTerminal'));

export function NewSessionDetail({
  user,
  options,
  onBack,
  activeSessions,
  title = '新建会话',
  centerComposer = false,
}: {
  user: User;
  options: NewSessionOptions;
  onBack: () => void;
  activeSessions?: AttentionSession[];
  title?: string;
  centerComposer?: boolean;
}) {
  const mobile = useMediaQuery('(max-width: 760px)');
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const element = body.current;
    if (!mobile || !centerComposer || !viewport || !element) return;
    const fit = () => {
      const available = viewport.offsetTop + viewport.height - element.getBoundingClientRect().top;
      element.style.maxHeight = `${Math.max(0, available)}px`;
    };
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    return () => {
      viewport.removeEventListener('resize', fit);
      viewport.removeEventListener('scroll', fit);
      element.style.removeProperty('max-height');
    };
  }, [centerComposer, mobile]);

  return (
    <section className="detail-panel new-session-detail" data-center-composer={centerComposer || undefined} aria-label={title}>
      <DetailHeader creationTitle={title} onBack={onBack} mobile={mobile} />
      <div className="detail-layout">
        <div ref={body} className={cx('timeline-column', user.role === 'admin' && 'with-composer')}>
          {user.role === 'admin' ? (
            <NewSessionComposer user={user} {...options} activeSessions={activeSessions} />
          ) : (
            <div className="timeline-scroll new-session-projects" role="status">
              新建会话需要管理员权限。
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

export function Detail(
  props: DetailProps & {
    result?: { turn: string | null; observed: number };
    linkedQuestion?: { workspaceName: string; observed: boolean; current?: AttentionRequest };
    pendingInteraction?: PendingSessionInteraction;
    workspaceName?: string;
    workspaceId?: string;
    offline?: boolean;
    canSend?: boolean;
    readOnly?: { reason: string; action: { label: string; run: () => void } };
    showApprovals?: boolean;
    messageUrl?: string;
    draftKey?: string;
    backLabel?: string;
    showWorkspaceInHeader?: boolean;
    summary?: DetailSummary;
    preview?: ReactNode;
    headerLocations?: ReadonlyMap<string, string>;
    displayActivity?: Pick<Session, 'status' | 'updatedAt'>;
    showSessionStatusWithPending?: boolean;
    headerActions?: ReactNode;
    menuActions?: (close: () => void) => ReactNode;
    onOpenOverview?: () => void;
    activeSessions?: AttentionSession[];
    taskWatch?: { watched: boolean; toggle: () => Promise<void> };
    overview?: {
      title: string;
      lastActiveAt: number;
      sessionId: string;
      hidden: boolean;
      approval: boolean;
      anchor: RefObject<HTMLElement | null>;
      resize?: { expanded: boolean; toggle: () => void };
      leading?: ReactNode;
      attention?: ReactNode;
      onOpen: () => void;
      onDismiss?: () => void;
    };
  },
) {
  const {
    user,
    onMessageSent,
    page,
    outlineData,
    outlineError,
    loading,
    syncing,
    error,
    onBack,
    onRetry,
    notify,
    connected,
    workspaceId,
    overview,
  } = props;
  const offline = !!props.offline || (!!overview && !connected);
  const questions = offline ? undefined : props.pendingInteraction?.questions;
  const model = useTimeline({
    ...props,
    visible: !overview?.hidden,
    embedded: !!overview,
    historyEnabled: !offline,
  });
  useScreenWakeLock(!overview);
  const mobile = useMediaQuery('(max-width: 760px)');
  const { setFollow, session } = model;
  const threadId = overview?.sessionId ?? session?.id;
  const showComposer = user.role === 'admin' && !props.readOnly;
  const control = useSessionControl(
    showComposer && !overview?.hidden && !offline && props.canSend !== false
      ? threadId
      : undefined,
    session?.status,
    workspaceId,
  );
  const actions = useSessionActions(notify);
  const [computerUseSession, setComputerUseSession] = useState('');
  const [terminalSession, setTerminalSession] = useState('');
  const [processSession, setProcessSession] = useState('');
  const [gitSession, setGitSession] = useState('');
  const [branchSession, setBranchSession] = useState('');
  const [filePreview, setFilePreview] = useState<{ sessionId: string; itemId: string; link: SessionFileLink }>();
  const [savingWatch, setSavingWatch] = useState(false);
  const [composerTarget, setComposerTarget] = useState<HTMLSpanElement | null>(null);
  const [composerHandle, setComposerHandle] = useState<MessageComposerHandle | null>(null);
  useEffect(() => setComputerUseSession(''), [session?.id]);
  useEffect(() => setTerminalSession(''), [session?.id]);
  useEffect(() => setProcessSession(''), [session?.id]);
  useEffect(() => setGitSession(''), [session?.id]);
  useEffect(() => setBranchSession(''), [session?.id]);
  useEffect(() => setFilePreview(undefined), [session?.id]);
  const openFile = useCallback((itemId: string, link: SessionFileLink) => {
    if (session?.id) setFilePreview({ sessionId: session.id, itemId, link });
  }, [session?.id]);
  return (
    <section className="detail-panel" aria-label={overview ? undefined : '会话详情'}>
      <DetailHeader
        key={session?.id ?? 'empty'}
        page={page}
        onBack={onBack}
        backLabel={props.backLabel}
        mobile={mobile}
        actions={props.headerActions}
        menuActions={props.menuActions}
        workspaceName={props.workspaceName}
        showWorkspace={props.showWorkspaceInHeader}
        locations={props.headerLocations}
        onOpenOverview={props.onOpenOverview}
        workspaceId={workspaceId}
        overview={overview && {
          ...overview,
          composer: showComposer
            ? <span ref={setComposerTarget} className="overview-compose-slot" />
            : overview.approval && <span className="running-overview-attention">待审批</span>,
        }}
        offline={offline}
        session={session}
        summary={props.summary}
        displayActivity={props.displayActivity}
        pendingStatus={pendingStatus(props.pendingInteraction)}
        showSessionStatusWithPending={props.showSessionStatusWithPending}
        desktopOwned={control.state?.owner === 'desktop'}
        mobileOutline={mobile && session ? (closeMenu) => (
          <MobileOutline
            key={session.id}
            outlineData={outlineData}
            outlineError={outlineError}
            page={page}
            model={model}
            closeMenu={closeMenu}
          />
        ) : undefined}
        onComputerUse={() => setComputerUseSession(session?.id ?? '')}
        onTerminal={!offline && user.role === 'admin' ? () => setTerminalSession(session?.id ?? '') : undefined}
        onProcessCleanup={
          !offline && user.role === 'admin' && page?.hasProcessCleanup && session
            ? () => setProcessSession(session.id)
            : undefined
        }
        onGitDiff={!offline && user.role === 'admin' ? () => setGitSession(session?.id ?? '') : undefined}
        onBranches={!offline && user.role === 'admin' ? () => setBranchSession(session?.id ?? '') : undefined}
        taskWatch={session && props.taskWatch && {
          watched: props.taskWatch.watched,
          busy: savingWatch,
          toggle: async () => {
            if (savingWatch || !props.taskWatch) return;
            setSavingWatch(true);
            try { await props.taskWatch.toggle(); }
            catch (error) { notify((error as Error).message); }
            finally { setSavingWatch(false); }
          },
        }}
      />
      {session && branchSession === session.id && (
        <SessionBranchDialog
          key={session.id}
          session={session}
          workspaceId={workspaceId}
          workspaceName={props.workspaceName}
          activeSessions={props.activeSessions}
          onClose={() => setBranchSession('')}
        />
      )}
      {session && gitSession === session.id && (
        <GitDiff
          key={session.id}
          session={session}
          user={user}
          workspaceId={workspaceId}
          onClose={() => setGitSession('')}
          onReviewSent={() => {
            setGitSession('');
            setFollow(true);
            onMessageSent();
            notify('审查请求已发送，请在当前会话中查看结果');
          }}
        />
      )}
      {session && terminalSession === session.id && (
        <Suspense fallback={null}>
          <ProjectTerminal
            key={session.id}
            session={session}
            workspaceId={workspaceId}
            onClose={() => setTerminalSession('')}
          />
        </Suspense>
      )}
      {session && processSession === session.id && (
        <ProcessCleanup
          key={session.id}
          sessionId={session.id}
          workspaceId={workspaceId}
          workspaceName={props.workspaceName}
          onClose={() => setProcessSession('')}
        />
      )}
      {page && session && computerUseSession === session.id && (
        <ComputerUseTimeline
          key={session.id}
          session={session}
          workspaceId={workspaceId}
          revision={page.version}
          onClose={() => setComputerUseSession('')}
        />
      )}
      {filePreview && filePreview.sessionId === session?.id && user.role === 'admin' && (
        <FilePreviewDialog
          key={`${filePreview.sessionId}:${filePreview.itemId}:${filePreview.link.id}`}
          {...filePreview}
          workspaceId={workspaceId}
          workspaceName={props.workspaceName}
          onClose={() => setFilePreview(undefined)}
        />
      )}
      {offline ? (
        <div className="alert warning" role="status">工作空间已离线，等待重新连接。</div>
      ) : error && (
        <div className="alert error" role="alert">
          <TriangleAlert size={16} />
          {error}
          <button onClick={onRetry} disabled={!!props.summary && loading}>重试</button>
        </div>
      )}
      {page?.warnings.map((w) => (
        <div key={w} className="alert warning">
          <TriangleAlert size={14} />
          {w}
        </div>
      ))}
      {page && props.readOnly && !offline && (
        <div className="alert warning" role="status">
          <span>{props.readOnly.reason}</span>
          <button type="button" onClick={props.readOnly.action.run}>{props.readOnly.action.label}</button>
        </div>
      )}
      {page && props.result?.turn && <TurnResult turn={props.result.turn} observed={props.result.observed} page={page} outline={outlineData} error={outlineError} model={model} />}
      {!!questions?.length && (
        <section className="turn-result session-pending-questions" aria-label="待答复问题">
          <div>
            <h2>待答复问题</h2>
            {questions.map(({ text, options }, index) => (
              <div key={index}>
                <p>{text}</p>
                {!!options.length && (
                  <ul className="attention-question-options">
                    {options.map((option, index) => <li key={index}>{option}</li>)}
                  </ul>
                )}
              </div>
            ))}
            <p>请在 {props.workspaceName} 的 Codex 客户端答复。</p>
          </div>
        </section>
      )}
      {props.linkedQuestion && <section className="turn-result" aria-label="待答复问题">
        <div><h2>待答复问题</h2><p>{props.linkedQuestion.current
          ? [markdownExcerpt(props.linkedQuestion.current.title), `请在 ${props.linkedQuestion.workspaceName} 的 Codex 答复。`].filter(Boolean).join(' · ')
          : props.linkedQuestion.observed ? '该问题不在当前待答复列表中。' : '暂无法确认此问题是否仍需答复。'}</p></div>
      </section>}
      <div className="detail-layout">
        <div className={cx('timeline-column', showComposer && 'with-composer')}>
          <Timeline
            page={page}
            loading={loading}
            syncing={syncing}
            error={error}
            connected={connected}
            workspaceId={workspaceId}
            historyEnabled={!offline}
            preview={props.preview}
            embedded={!!overview}
            reconnect={props.reconnect}
            model={model}
            copied={actions.copied}
            onQuote={showComposer ? composerHandle?.quoteMessage : undefined}
            onOpenFile={user.role === 'admin' ? openFile : undefined}
          >
            {!mobile && (!props.summary || page) && (
              <Outline
                key={session?.id}
                outlineData={outlineData}
                outlineError={outlineError}
                page={page}
                model={model}
              />
            )}
          </Timeline>
          {threadId && showComposer && (
            <MessageComposer
              key={threadId}
              ref={setComposerHandle}
              user={user}
              threadId={threadId}
              workspaceId={workspaceId}
              control={control}
              offline={offline}
              showApprovals={!offline && props.showApprovals !== false}
              messageUrl={props.messageUrl}
              draftKey={props.draftKey}
              context={page?.context}
              overview={overview && {
                title: `${props.workspaceName} · ${overview.title}`,
                online: connected,
                hidden: overview.hidden,
                approval: overview.approval,
                anchor: overview.anchor,
                triggerTarget: composerTarget,
                notify,
              }}
              onAccepted={() => {
                setFollow(true);
                onMessageSent();
              }}
            />
          )}
        </div>
      </div>
    </section>
  );
}
