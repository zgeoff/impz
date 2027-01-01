import type { Config } from '../config';
import { ImpClaimError } from '../core/claims/imp-claim-error';
import { deriveSlotAddress } from '../core/drivers/network/derive-slot-address';
import { buildRefused } from '../core/tables/refused';
import type { OpenImpGuest } from '../core/uses/create-guest-opener';
import { isImpdError } from '../platform/errors/impd-error';
import { openUpstreamSocket } from '../platform/http/open-upstream-socket';
import { stripSessionCookie } from '../platform/http/session-cookie';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { ForwardedPeers } from '../services/wake-proxy/forwarded-peers';
import type { OpenedGuest } from '../services/wake-proxy/types';
import { buildImpdLog } from './build-impd-log';
import type { createWakeProxy } from './create-parts';
import type { ImpdDeps } from './impd-deps';

type WakeProxyDeps = Parameters<typeof createWakeProxy>[0];

interface WakeProxyAssembly extends Omit<WakeProxyDeps, 'imps'> {
  readonly openGuest: WakeProxyDeps['imps']['openGuest'];
}

interface ProxyDrivers
  extends Pick<ImpdDeps, 'proxyPorts'>, Pick<WakeProxyAssembly, 'readTailnetHost'> {
  readonly peers: ForwardedPeers;
  readonly openGuest: (...opening: Parameters<OpenImpGuest>) => Promise<OpenedGuest>;
}

export function buildWakeProxyAssembly(
  config: Pick<Config, 'proxyPort' | 'apiPort' | 'subnet' | 'portBase'>,
  drivers: ProxyDrivers,
): WakeProxyAssembly {
  return {
    settings: {
      mainPort: drivers.proxyPorts?.proxy ?? config.proxyPort,
      shownPort: config.proxyPort,
      portOfSlot:
        drivers.proxyPorts?.slot ?? ((slot) => deriveSlotAddress(slot, config).tailnetPort),
      apiPort: config.apiPort,
    },
    peers: drivers.peers,
    readTailnetHost: drivers.readTailnetHost,
    log: buildImpdLog('proxy'),
    startTimer: startRealTimer,
    stripSessionCookie,
    openUpstreamSocket,

    // the ID picks the imp, and the label is only what an error calls it
    openGuest: async (route, signal) => {
      try {
        return await drivers.openGuest(
          {
            kind: 'resolved',
            imp: { id: route.id, name: route.label, project: null },
            reference: route.label,
            ...(route.by !== undefined && { by: route.by }),
          },
          { mode: 'wake', countAs: 'proxy', isRequest: true, signal },
        );
      } catch (error) {
        if (error instanceof ImpClaimError) {
          return error.refusal;
        }

        if (isImpdError(error, 'NOT_FOUND')) {
          return buildRefused(error.code, error.message);
        }

        throw error;
      }
    },
  };
}
