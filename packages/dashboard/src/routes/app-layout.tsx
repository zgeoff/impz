import { isManageOnAll } from '@impz/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { Button } from '../button/button';
import { ErrorText } from '../error-text/error-text';
import { useImpd } from '../impd/impd';
import { LIVE, SLOW } from '../impd/live';
import { sendLogout } from '../impd/send-login';
import { useImpdEvents } from '../impd/use-impd-events';
import styles from './app-layout.module.css';

export function AppLayout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const impd = useImpd();
  const identity = useQuery({ ...impd.query.tokens.whoami.queryOptions(), ...SLOW });
  const managesHost = identity.data !== undefined && isManageOnAll(identity.data);
  const info = useQuery({ ...impd.query.system.info.queryOptions(), ...LIVE });
  const rebootReason = info.data?.rebootReason ?? null;

  useImpdEvents();

  // the next person at this browser must not see the last one's imps
  const logout = useMutation({
    mutationFn: () => sendLogout(impd.client),
    onSuccess: async () => {
      await navigate({ to: '/login' });

      queryClient.clear();
    },
  });

  return (
    <div className={styles['layout']}>
      <nav className={styles['nav']}>
        <span className={styles['brand']}>imp</span>
        <Link to="/" activeOptions={{ exact: true }} activeProps={{ className: styles['active'] }}>
          Imps
        </Link>
        <Link to="/images" activeProps={{ className: styles['active'] }}>
          Images
        </Link>
        <Link to="/ram" activeProps={{ className: styles['active'] }}>
          RAM
        </Link>
        <Link to="/calls" activeProps={{ className: styles['active'] }}>
          Calls
        </Link>
        {managesHost && (
          <Link to="/tokens" activeProps={{ className: styles['active'] }}>
            Tokens
          </Link>
        )}
        <div className={styles['session']}>
          {identity.data !== undefined && (
            <span className={styles['identity']}>
              {identity.data.name} ({identity.data.scope})
            </span>
          )}
          <Button
            disabled={logout.isPending}
            onClick={() => {
              logout.mutate();
            }}
          >
            Log out
          </Button>
        </div>
      </nav>
      {rebootReason !== null && (
        <p className={styles['warning']} role="alert">
          host needs a reboot: {rebootReason}
        </p>
      )}
      <ErrorText error={logout.error} />
      <main className={styles['main']}>
        <Outlet />
      </main>
    </div>
  );
}
