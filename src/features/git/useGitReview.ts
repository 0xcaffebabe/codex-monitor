import { useEffect, useState } from 'react';
import { api } from '../../api';
import { workspaceUrl } from '../../workspace-scope';

export function useGitReview(sessionId: string, workspaceId?: string) {
  const [state, setState] = useState<{ available: boolean; reason?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    const route = `/api/sessions/${sessionId}/control`;
    void api<{ available: boolean; reason?: string }>(workspaceId ? workspaceUrl(route, workspaceId) : route, {
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) setState(result);
      })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setState({ available: false, reason: error.message });
      });
    return () => controller.abort();
  }, [sessionId, workspaceId]);
  return state;
}
