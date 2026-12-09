import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import type {
  MainNodeMergeCandidate, MainNodeMergeCandidates, MainNodeMergeReceipt, MainNodeMergeRequest,
} from '../../control-types';
import { newRequestId } from '../control/request-id';

export function useMainNodeMerge(revision: string, recipientId: string, onCommitted: () => void) {
  const base = '/api/main-node/' + revision + '/sessions/' + recipientId;
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MainNodeMergeCandidates>();
  const [selection, setSelection] = useState<{ candidate: MainNodeMergeCandidate; input: MainNodeMergeRequest }>();
  const [receipt, setReceipt] = useState<MainNodeMergeReceipt>();
  const [restoring, setRestoring] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [offset, setOffset] = useState(0);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const submitting = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void api<{ receipt: MainNodeMergeReceipt | null }>(base + '/merges', { signal: controller.signal })
      .then(({ receipt }) => {
        if (receipt && !controller.signal.aborted) setReceipt(receipt);
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) setReadError((error as Error).message);
      }).finally(() => {
        if (!controller.signal.aborted) setRestoring(false);
      });
    return () => controller.abort();
  }, [base]);

  const choosing = !restoring && !selection && !receipt;
  useEffect(() => {
    if (!choosing) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ q: query.trim(), offset: String(offset) });
    setLoading(true);
    setReadError('');
    const timer = setTimeout(async () => {
      try {
        const page = await api<MainNodeMergeCandidates>(base + '/merge-candidates?' + params, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setResults((previous) => {
          if (!offset || !previous) return page;
          const seen = new Set(previous.candidates.map(({ id }) => id));
          return { ...page, candidates: [...previous.candidates, ...page.candidates.filter(({ id }) => !seen.has(id))] };
        });
      } catch (error) {
        if (!controller.signal.aborted) setReadError((error as Error).message);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, query ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [attempt, base, choosing, offset, query]);

  const pendingId = receipt?.delivery.state === 'pending' ? receipt.requestId : undefined;
  useEffect(() => {
    if (!pendingId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api<MainNodeMergeReceipt>(base + '/merges/' + pendingId, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setReceipt(next);
        setError('');
        if (next.delivery.state !== 'pending') return;
      } catch (error) {
        if (controller.signal.aborted) return;
        setError((error as Error).message);
      }
      timer = setTimeout(poll, 1200);
    };
    timer = setTimeout(poll, 600);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [base, pendingId]);

  async function submit() {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || submitting.current) return;
    const retry = receipt?.delivery.state === 'failed';
    if (!retry && (!selection || receipt)) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await api<MainNodeMergeReceipt>(
        base + '/merges' + (retry ? '/' + receipt.requestId + '/retry' : ''),
        { method: 'POST', body: JSON.stringify(retry ? {} : selection?.input), signal },
      );
      if (signal.aborted) return;
      setReceipt(next);
      onCommitted();
    } catch (error) {
      if (!signal.aborted) setError((error as Error).message);
    } finally {
      submitting.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  return {
    query, results, selection, receipt, busy, restoring, loading, error, readError, submit,
    search: (value: string) => {
      setQuery(value);
      setResults(undefined);
      setLoading(true);
      setOffset(0);
    },
    more: () => {
      if (results?.nextOffset != null) setOffset(results.nextOffset);
    },
    retryRead: () => setAttempt((value) => value + 1),
    select: (candidate: MainNodeMergeCandidate) => {
      setSelection({ candidate, input: { sourceId: candidate.id, requestId: newRequestId() } });
      setError('');
    },
    back: () => {
      setSelection(undefined);
      setReceipt(undefined);
      setError('');
      setResults(undefined);
      setOffset(0);
    },
  };
}
