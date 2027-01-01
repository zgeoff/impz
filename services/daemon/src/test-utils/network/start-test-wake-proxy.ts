import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { createImpFollowers } from '../../core/state/create-imp-followers';
import { listCoreImps, readImpSnapshot } from '../../core/write-imp/read-core-imp';
import { buildWakeProxyAssembly } from '../../impd/build-wake-proxy-assembly';
import { createWakeProxy } from '../../impd/create-parts';
import type { ImpDatabase } from '../../platform/db/open-database';

type Assembly = Parameters<typeof buildWakeProxyAssembly>;

type WakeProxyDeps = Parameters<typeof createWakeProxy>[0];

interface TestWakeProxyOptions extends Partial<
  Omit<WakeProxyDeps, 'settings' | 'imps' | 'peers' | 'readTailnetHost'>
> {
  readonly peers: WakeProxyDeps['peers'];
  readonly config: Assembly[0];
  readonly db: ImpDatabase;
  readonly imps: Pick<Assembly[1], 'openGuest'>;
  readonly ports?: Assembly[1]['proxyPorts'];

  // a stand-in that calls no listener leaves the proxy with what its last sync read
  readonly followImps?: WakeProxyDeps['imps']['followImps'];
}

// Serves names from the call on, and each imp's own port from the first sync on.
export function startTestWakeProxy(options: TestWakeProxyOptions) {
  const { config, db, imps, peers, ports, followImps, ...settings } = options;
  const activity = { isBusy: () => false, uses: () => ({}) };

  const { openGuest, ...assembly } = buildWakeProxyAssembly(config, {
    peers,
    readTailnetHost: null,
    openGuest: imps.openGuest,
    ...(ports !== undefined && { proxyPorts: ports }),
  });

  const proxy = createWakeProxy({
    ...assembly,
    ...settings,
    imps: {
      listImps: (which) => listCoreImps(db, which, activity),
      followImps: followImps ?? createImpFollowers(db, activity).followImps,
      readImp: async (id) => {
        const snapshot = await readImpSnapshot(db, id, activity);

        return snapshot?.imp ?? null;
      },
      openGuest,
    },
  });

  const main = proxy.startMain();
  const following = proxy.afterImps();

  ignoreRejection(following, 'a sync throws it');

  const state: { opened: Promise<unknown> | null } = { opened: null };

  return {
    ...proxy,
    port: main.port ?? 0,
    syncListeners: async () => {
      await following;

      await proxy.syncListeners();

      state.opened ??= proxy.open();

      await state.opened;
    },
    stop: async () => {
      await toSettledResult(following);

      await proxy.stop();
    },
  };
}
