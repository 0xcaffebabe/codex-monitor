import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { Sub2ApiEndpoint, Sub2ApiSettings } from '../../sub2api-types';

const endpoint = '/api/sub2api/settings';

export type Sub2ApiSettingsOptions = {
  notify?: (message: string) => void;
  onChange?: () => void;
};

export function useSub2ApiSettings({ notify, onChange }: Sub2ApiSettingsOptions) {
  const [endpoints, setEndpoints] = useState<Sub2ApiEndpoint[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [adminKey, setAdminKey] = useState('');
  const [pending, setPending] = useState<'load' | 'save' | 'remove' | null>('load');
  const [error, setError] = useState('');
  const selected = endpoints.find(({ id }) => id === selectedId);

  function loadDraft(saved?: Sub2ApiEndpoint) {
    setSelectedId(saved?.id ?? '');
    setName(saved?.name ?? '');
    setBaseUrl(saved?.baseUrl ?? '');
    setAdminKey('');
    setError('');
  }

  useEffect(() => {
    const abort = new AbortController();
    void api<Sub2ApiSettings>(endpoint, { signal: abort.signal })
      .then((data) => {
        if (abort.signal.aborted) return;
        setEndpoints(data.endpoints);
        loadDraft(data.endpoints[0]);
      })
      .catch((e: Error) => {
        if (!abort.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setPending(null);
      });
    return () => abort.abort();
  }, []);

  async function update(action: 'save' | 'remove') {
    setPending(action);
    setError('');
    try {
      const path = selected ? endpoint + '/' + selected.id : endpoint;
      const result = await api<Sub2ApiSettings>(
        path,
        action === 'remove'
          ? { method: 'DELETE' }
          : {
              method: selected ? 'PUT' : 'POST',
              body: JSON.stringify({ name, baseUrl, adminKey: adminKey.trim() || undefined }),
            },
      );
      setEndpoints(result.endpoints);
      loadDraft(
        action === 'remove'
          ? result.endpoints[0]
          : result.endpoints.find((item) =>
              selected ? item.id === selected.id : item.name === name.trim(),
            ),
      );
      onChange?.();
      notify?.(action === 'remove' ? 'Sub2API 配置已移除' : 'Sub2API 配置已保存');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(null);
    }
  }

  return {
    endpoints,
    selected,
    select: (id: string) => loadDraft(endpoints.find((item) => item.id === id)),
    name,
    setName,
    baseUrl,
    setBaseUrl,
    adminKey,
    setAdminKey,
    pending,
    error,
    update,
    dirty:
      name.trim() !== (selected?.name ?? '') ||
      baseUrl.trim() !== (selected?.baseUrl ?? '') ||
      !!adminKey.trim(),
  };
}
