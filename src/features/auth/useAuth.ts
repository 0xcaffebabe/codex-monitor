import { useCallback, useEffect, useState } from 'react';
import { api, clearToken, currentUser, getToken, post } from '../../api';
import type { User } from '../../types';
import { defaultHomePath } from '../../workspace-scope';

export function useAuth() {
  const [user, setUser] = useState<User | null>(null),
    [loading, setLoading] = useState(true),
    [configured, setConfigured] = useState(true),
    [notice, setNotice] = useState('');
  const login = useCallback((user: User) => {
    const { pathname, search, hash } = location;
    if (pathname === '/login' || pathname === '/login/' || (pathname === '/' && !search && !hash)) {
      history.replaceState(history.state, '', defaultHomePath);
    }
    setConfigured(true);
    setNotice('');
    setUser(user);
  }, []);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const s = await api<{ configured: boolean }>('/api/auth/status');
        if (alive) setConfigured(s.configured);
        if (getToken()) {
          const u = await currentUser();
          if (alive) login(u);
        }
      } catch (e) {
        if (alive) setNotice((e as Error).message);
      } finally {
        if (alive) setLoading(false);
      }
    };
    void load();
    const logout = () => setUser(null);
    const storage = (e: StorageEvent) => {
      if (e.key === 'codex-monitor.auth.v1' && !e.newValue) logout();
    };
    window.addEventListener('monitor:logout', logout);
    window.addEventListener('storage', storage);
    return () => {
      alive = false;
      window.removeEventListener('monitor:logout', logout);
      window.removeEventListener('storage', storage);
    };
  }, [login]);

  const logout = async () => {
    try {
      await post('/api/auth/logout');
    } finally {
      clearToken();
    }
  };
  return { user, loading, configured, notice, login, logout };
}
