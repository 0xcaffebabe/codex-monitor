import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes } from 'react';
import type { OutlineEntry, SessionOutline, SessionPage, SessionReconnect, TimelineAnchor, User } from '../../types';
import { groupTimelineEvents } from './session-model';

export type DetailProps = {
  user: User;
  onMessageSent: () => void;
  page?: SessionPage;
  outlineData?: SessionOutline;
  outlineError: string;
  onOutlineEntry: (entry: OutlineEntry) => Promise<void>;
  focusAnchor?: TimelineAnchor;
  onLoadAnchor?: (anchor: TimelineAnchor, signal: AbortSignal) => Promise<string | undefined>;
  loading: boolean;
  syncing?: boolean;
  error: string;
  onBack?: () => void;
  onRetry: () => void;
  onOlder: () => Promise<void>;
  notify: (s: string) => void;
  connected: boolean;
  reconnect?: SessionReconnect;
};
export function useTimeline({
  page,
  outlineData,
  onOutlineEntry,
  focusAnchor,
  onLoadAnchor,
  error,
  onOlder,
  notify,
  reconnect,
  visible = true,
  embedded = false,
  historyEnabled = true,
}: DetailProps & { visible?: boolean; embedded?: boolean; historyEnabled?: boolean }) {
  const id = useId();
  const eventPrefix = embedded ? `event-${id}-` : 'event-';
  const [activeEntry, setActiveEntry] = useState(''),
    [jumpingEntry, setJumpingEntry] = useState(''),
    [jumpTarget, setJumpTarget] = useState(''),
    [follow, setFollow] = useState(true),
    [olderBusy, setOlderBusy] = useState(false),
    [olderFailed, setOlderFailed] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null),
    bottomRef = useRef<HTMLDivElement>(null),
    positionedSessionId = useRef('');
  const scrollLock = useRef(false);
  const previousScrollTop = useRef(0);
  const touchY = useRef<number | null>(null);
  const olderRequest = useRef<object | null>(null);
  const olderScroll = useRef<{
    sessionId: string;
    before: number;
    anchor?: HTMLElement;
    offset: number;
    height: number;
    top: number;
  } | null>(null);
  const session = page?.session;
  const focusError = useRef(notify);
  focusError.current = notify;
  useEffect(() => {
    setFollow(true);
    setActiveEntry('');
    setJumpTarget('');
    setOlderBusy(false);
    setOlderFailed(false);
    olderRequest.current = null;
    olderScroll.current = null;
    positionedSessionId.current = '';
    scrollLock.current = false;
    previousScrollTop.current = 0;
    touchY.current = null;
  }, [session?.id]);
  function rememberOlderPosition() {
    const el = scrollRef.current,
      position = olderScroll.current;
    if (!el || !position) return;
    const top = el.getBoundingClientRect().top;
    position.anchor = [...el.querySelectorAll<HTMLElement>('[id^="event-"]')].find(
      (event) => event.getBoundingClientRect().bottom > top,
    );
    position.offset = position.anchor ? position.anchor.getBoundingClientRect().top - top : 0;
    position.height = el.scrollHeight;
    position.top = el.scrollTop;
  }
  async function loadOlder() {
    if (!historyEnabled || !visible || !session || page?.before == null || olderRequest.current || scrollLock.current) return;
    const request = {};
    olderRequest.current = request;
    olderScroll.current = {
      sessionId: session.id,
      before: page.before,
      offset: 0,
      height: 0,
      top: 0,
    };
    rememberOlderPosition();
    setFollow(false);
    setOlderFailed(false);
    setOlderBusy(true);
    try {
      await onOlder();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      if (olderRequest.current === request) {
        olderRequest.current = null;
        setOlderBusy(false);
      }
    }
  }
  function readOlderFromInput(target: EventTarget | null) {
    const el = scrollRef.current;
    if (!visible || !el || positionedSessionId.current !== session?.id || scrollLock.current) return;
    // Let a nested tool/code panel consume its own upward scroll first.
    for (
      let node = target instanceof Element ? target : null;
      node && node !== el;
      node = node.parentElement
    )
      if (node.scrollTop > 0) return;
    setFollow(false);
    if (el.scrollTop <= 80 && !olderFailed && !error) void loadOlder();
  }
  useLayoutEffect(() => {
    const el = scrollRef.current,
      position = olderScroll.current;
    if (!visible || !el || !position) return;
    if (position.sessionId !== session?.id || scrollLock.current) {
      olderScroll.current = null;
      return;
    }
    if (page?.before !== position.before) {
      el.scrollTop = position.anchor?.isConnected
        ? el.scrollTop +
          position.anchor.getBoundingClientRect().top -
          el.getBoundingClientRect().top -
          position.offset
        : position.top + el.scrollHeight - position.height;
      previousScrollTop.current = el.scrollTop;
      olderScroll.current = null;
    } else if (!olderBusy) {
      olderScroll.current = null;
      setOlderFailed(true);
    }
  }, [page, olderBusy, session?.id, visible]);
  useEffect(() => {
    if (outlineData)
      setActiveEntry((previous) =>
        outlineData.entries.some((entry) => entry.id === previous)
          ? previous
          : outlineData.entries.at(-1)?.id || '',
      );
  }, [outlineData]);
  async function jumpToEntry(entry: OutlineEntry) {
    setFollow(false);
    scrollLock.current = true;
    setJumpingEntry(entry.id);
    try {
      await onOutlineEntry(entry);
      setFollow(false);
      setActiveEntry(entry.id);
      setJumpTarget(entry.id);
    } catch (error) {
      scrollLock.current = false;
      notify((error as Error).message);
    } finally {
      setJumpingEntry('');
    }
  }
  useEffect(() => {
    if (!session?.id || !visible || !focusAnchor || !onLoadAnchor || !historyEnabled) return;
    const controller = new AbortController();
    const releaseFocus = () => {
      scrollLock.current = false;
      if (positionedSessionId.current !== session.id) setFollow(true);
    };
    scrollLock.current = true;
    setFollow(false);
    void onLoadAnchor(focusAnchor, controller.signal).then((eventId) => {
      if (controller.signal.aborted) return;
      if (eventId) setJumpTarget(eventId);
      else releaseFocus();
    }, (error: Error) => {
      if (controller.signal.aborted) return;
      releaseFocus();
      focusError.current(error.message);
    });
    return () => {
      controller.abort();
      scrollLock.current = false;
    };
  }, [focusAnchor, onLoadAnchor, session?.id, visible, historyEnabled]);
  useEffect(() => {
    if (!jumpTarget) return;
    const scroll = scrollRef.current;
    const target = scroll?.querySelector('#' + CSS.escape(eventPrefix + jumpTarget));
    if (!scroll || !target) return;
    const group = target.closest<HTMLDetailsElement>('details.activity-group');
    if (group) {
      group.open = true;
      group.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
    }
    const anchor = group ?? target;
    scroll.scrollTop += anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    positionedSessionId.current = session?.id ?? '';
    previousScrollTop.current = scroll.scrollTop;
    setJumpTarget('');
    requestAnimationFrame(() => {
      scrollLock.current = false;
    });
  }, [eventPrefix, jumpTarget, page, session?.id]);
  useEffect(() => {
    if (visible && follow && page) {
      const frame = requestAnimationFrame(() => {
        if (scrollLock.current) return;
        scrollRef.current?.scrollTo({
          top: scrollRef.current.scrollHeight,
          behavior: !embedded && positionedSessionId.current === session?.id ? 'smooth' : 'instant',
        });
        positionedSessionId.current = session?.id || '';
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [page, follow, session?.id, reconnect, visible, embedded]);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !visible || !follow) return;
    const observer = new ResizeObserver(() => {
      if (!scrollLock.current) {
        element.scrollTop = element.scrollHeight;
        previousScrollTop.current = element.scrollTop;
      }
    });
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, [visible, follow]);
  useEffect(() => {
    if (!historyEnabled || !visible || !session || page?.before == null || olderBusy || olderFailed || error) return;
    const frame = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (
        el &&
        positionedSessionId.current === session.id &&
        !scrollLock.current &&
        el.clientHeight &&
        (el.scrollHeight <= el.clientHeight || !page.events.length || (!follow && el.scrollTop <= 80))
      )
        void loadOlder();
    });
    return () => cancelAnimationFrame(frame);
  }, [page, olderBusy, olderFailed, error, follow, session?.id, visible, historyEnabled]);
  const events = page?.events ?? [];
  const outlineEntries = useMemo(
    () =>
      outlineData?.entries ??
      (page?.events.filter((e) => e.kind === 'user') ?? []).map((event, index) => ({
        id: event.id,
        ordinal: index,
        timestamp: event.timestamp,
        prompt: event.text,
        reply: '',
        tools: 0,
        status: session?.status ?? 'idle',
      })),
    [outlineData, page?.events, session?.status],
  );
  useEffect(() => {
    if (!visible || !scrollRef.current) return;
    const el = scrollRef.current;
    const anchors = outlineEntries.flatMap((entry) => {
      const node = el.querySelector('#' + CSS.escape(eventPrefix + entry.id));
      return node ? [{ id: entry.id, node }] : [];
    });
    let frame = 0;
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (scrollLock.current || !anchors.length) return;
        const readingLine = el.getBoundingClientRect().top + Math.min(el.clientHeight * 0.2, 100);
        let current = anchors[0].id;
        for (const anchor of anchors) {
          if (anchor.node.getBoundingClientRect().top > readingLine) break;
          current = anchor.id;
        }
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 8) current = anchors.at(-1)!.id;
        setActiveEntry(current);
      });
    }
    el.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener('scroll', schedule);
      observer.disconnect();
    };
  }, [eventPrefix, outlineEntries, page, visible]);

  const scrollHandlers: HTMLAttributes<HTMLDivElement> = {
    onWheel(event) {
      if (event.deltaY < 0) readOlderFromInput(event.target);
    },
    onTouchStart(event) {
      touchY.current = event.touches.length === 1 ? event.touches[0].clientY : null;
    },
    onTouchMove(event) {
      const next = event.touches.length === 1 ? event.touches[0].clientY : null;
      if (next !== null && touchY.current !== null && next > touchY.current)
        readOlderFromInput(event.target);
      touchY.current = next;
    },
    onTouchEnd() {
      touchY.current = null;
    },
    onTouchCancel() {
      touchY.current = null;
    },
    onKeyDown(event) {
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) readOlderFromInput(event.target);
    },
    onScroll() {
      if (!visible) return;
      const el = scrollRef.current;
      const downward = !!el && el.scrollTop > previousScrollTop.current;
      previousScrollTop.current = el?.scrollTop ?? 0;
      if (el && !scrollLock.current) {
        if (olderScroll.current?.before === page?.before) rememberOlderPosition();
        const nearTop = page?.before != null && el.scrollTop <= 80;
        const readingOlder = !!olderRequest.current || (!follow && (!downward || nearTop));
        const bottomGap = el.scrollHeight - el.scrollTop - el.clientHeight;
        setFollow(!readingOlder && bottomGap < 140);
        if (
          positionedSessionId.current === session?.id &&
          nearTop &&
          (!follow || bottomGap >= 140) &&
          !olderFailed &&
          !error
        )
          void loadOlder();
      }
    },
    onToggle(event) {
      if (event.target instanceof HTMLDetailsElement && event.target.open) setFollow(false);
    },
  };
  function jumpToLatest() {
    setFollow(true);
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }
  return {
    activeEntry,
    jumpingEntry,
    follow,
    setFollow,
    olderBusy,
    olderFailed,
    scrollRef,
    bottomRef,
    session,
    loadOlder,
    jumpToEntry,
    events,
    blocks: groupTimelineEvents(events),
    scrollHandlers,
    jumpToLatest,
    outlineEntries,
    eventPrefix,
  };
}
export type TimelineModel = ReturnType<typeof useTimeline>;
