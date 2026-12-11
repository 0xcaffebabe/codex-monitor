import { LoaderCircle } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Login } from '../features/auth/Login';
import { useAuth } from '../features/auth/useAuth';
import { WorkspaceHost } from '../features/workspaces/WorkspaceHost';
import { Brand } from '../shared/ui/Brand';
import { isMainNodeRoute } from '../workspace-scope';
import { useTheme } from './useTheme';

const MainNodePage = lazy(() => import('../features/main-node/MainNodePage'));

export function App() {
  const { user, loading, configured, notice, login, logout } = useAuth();
  const { dark, setDark } = useTheme();
  if (loading)
    return (
      <div className="full-loader">
        <Brand />
        <LoaderCircle className="spin" />
        <span>连接工作空间…</span>
      </div>
    );
  if (user && isMainNodeRoute()) {
    return (
      <Suspense fallback={<div className="full-loader" role="status">正在打开 Main Node…</div>}>
        <MainNodePage key={user.id} user={user} onLogout={logout} dark={dark} setDark={setDark} />
      </Suspense>
    );
  }
  return user ? (
    <WorkspaceHost user={user} onLogout={logout} dark={dark} setDark={setDark} />
  ) : (
    <Login configured={configured} notice={notice} onLogin={login} />
  );
}
