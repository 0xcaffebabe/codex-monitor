import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { DetailLoader } from '../../detail-loader';
import { findTimelineAnchor, type OutlineEntry, type SessionOutline, type SessionPage, type TimelineAnchor } from '../../types';
import { workspaceUrl } from '../../workspace-scope';
import { mergeSessionPage } from './session-model';

export function useSessionDetail(
  selected: string | undefined,
  workspaceId: string,
  { poll = false, enabled = true, turnId }: { poll?: boolean; enabled?: boolean; turnId?: string } = {},
) {
  const [page, setPage] = useState<SessionPage>(),
    [outlineData, setOutlineData] = useState<SessionOutline>(),
    [outlineError, setOutlineError] = useState(''),
    [detailError, setDetailError] = useState(''),
    [detailSyncing, setDetailSyncing] = useState(false),
    [detailBusy, setDetailBusy] = useState(false);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const workspaceRef = useRef(workspaceId);
  workspaceRef.current = workspaceId;
  const detailKey = JSON.stringify([workspaceId, selected, turnId]);
  const loadedKey = useRef('');
  const detailPageRef = useRef<SessionPage | undefined>(undefined);
  const outlineRequest = useRef<{ id: string; controller: AbortController } | null>(null);
  const outlineReloadRef = useRef<((id: string) => Promise<void>) | null>(null);
  const navigatingOutline = useRef(false);
  const pageLimit = poll ? 40 : 70;
  const detailLoader = useMemo(
    () =>
      new DetailLoader({
        onPage(data, older) {
          if (workspaceRef.current !== workspaceId || selectedRef.current !== data.session.id)
            return;
          const id = data.session.id;
          detailPageRef.current = mergeSessionPage(detailPageRef.current, data, older);
          setPage(detailPageRef.current);
          setDetailSyncing(false);
          setDetailError('');
          if (!older) void outlineReloadRef.current?.(id);
        },
        onError(id, error) {
          if (workspaceRef.current === workspaceId && selectedRef.current === id)
            setDetailError(error.message);
        },
        onPending(id) {
          if (workspaceRef.current !== workspaceId || selectedRef.current !== id) return;
          setDetailBusy(true);
          setDetailSyncing(true);
          setDetailError('');
        },
        onSettled(id) {
          if (workspaceRef.current !== workspaceId || selectedRef.current !== id) return;
          setDetailBusy(false);
          setDetailSyncing(false);
        },
      }, poll ? workspaceId : undefined, turnId),
    [poll, turnId, workspaceId],
  );
  const loadDetail = useCallback(
    (id: string, older = false, before?: number) => {
      if (workspaceRef.current !== workspaceId) return Promise.resolve();
      if (selectedRef.current === id && !older && !detailPageRef.current) {
        setDetailBusy(true);
        setDetailError('');
      }
      return detailLoader.load(id, older, before, pageLimit);
    },
    [detailLoader, pageLimit, workspaceId],
  );
  const loadOutline = useCallback(
    async (id: string) => {
      if (workspaceRef.current !== workspaceId) return;
      if (outlineRequest.current?.id === id) return;
      outlineRequest.current?.controller.abort();
      const request = { id, controller: new AbortController() };
      outlineRequest.current = request;
      try {
        const route = `/api/sessions/${encodeURIComponent(id)}/outline`;
        const data = await api<SessionOutline>(poll ? workspaceUrl(route, workspaceId) : route, {
          signal: request.controller.signal,
        });
        if (
          workspaceRef.current === workspaceId &&
          selectedRef.current === id &&
          !request.controller.signal.aborted
        ) {
          setOutlineData(data);
          setOutlineError('');
        }
      } catch (error) {
        if (
          workspaceRef.current === workspaceId &&
          selectedRef.current === id &&
          !request.controller.signal.aborted
        )
          setOutlineError((error as Error).message);
      } finally {
        if (outlineRequest.current === request) outlineRequest.current = null;
      }
    },
    [poll, workspaceId],
  );
  outlineReloadRef.current = loadOutline;
  const loadAnchor = useCallback(
    async (anchor: TimelineAnchor, signal?: AbortSignal) => {
      const id = selectedRef.current;
      if (!id) return;
      navigatingOutline.current = true;
      try {
        while (!signal?.aborted && workspaceRef.current === workspaceId && selectedRef.current === id) {
          const current = detailPageRef.current;
          const found = current && findTimelineAnchor(current.events, anchor);
          if (found) return found.id;
          const before = current?.before;
          if (before === null || before === undefined)
            throw new Error('暂时无法定位原记录，请重试');
          await detailLoader.load(id, true, before, 200);
          if (workspaceRef.current !== workspaceId || selectedRef.current !== id) return;
          if (detailPageRef.current?.before === before) throw new Error('历史记录加载失败，请重试');
        }
      } finally {
        navigatingOutline.current = false;
      }
    },
    [detailLoader, workspaceId],
  );
  const loadOutlineEntry = useCallback(async (entry: OutlineEntry) => {
    await loadAnchor({ eventId: entry.id });
  }, [loadAnchor]);

  useEffect(() => {
    loadedKey.current = detailKey;
    setPage(undefined);
    detailPageRef.current = undefined;
    setOutlineData(undefined);
    setOutlineError('');
    setDetailError('');
    setDetailSyncing(false);
    setDetailBusy(!!selected);
    if (selected && !poll) void loadDetail(selected);
    return () => {
      detailLoader.cancel();
      outlineRequest.current?.controller.abort();
      outlineRequest.current = null;
      navigatingOutline.current = false;
    };
  }, [detailKey, selected, detailLoader, loadDetail, poll]);

  useEffect(() => {
    if (!poll || !enabled || !selected) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const refresh = async () => {
      if (!document.hidden && !navigatingOutline.current) await loadDetail(selected);
      if (!stopped) timer = setTimeout(() => void refresh(), 1500);
    };
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
      detailLoader.cancel();
      outlineRequest.current?.controller.abort();
      outlineRequest.current = null;
      setDetailSyncing(false);
      setDetailBusy(!detailPageRef.current);
    };
  }, [detailLoader, enabled, loadDetail, poll, selected]);

  const current = loadedKey.current === detailKey;
  return {
    page: current ? page : undefined,
    outlineData: current ? outlineData : undefined,
    outlineError: current ? outlineError : '',
    detailError: current ? detailError : '',
    detailBusy: current ? detailBusy : !!selected,
    detailSyncing: current && detailSyncing,
    loadDetail,
    loadOutline,
    loadOutlineEntry,
    loadAnchor,
    navigatingOutline,
  };
}
