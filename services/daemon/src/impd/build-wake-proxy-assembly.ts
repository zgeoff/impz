import type { Config } from '../config';
import { deriveSlotAddress } from '../core/drivers/network/derive-slot-address';
import type { CheckedTarget } from '../core/write-imp/ask';
import type { ForwardedPeers } from '../services/wake-proxy/forwarded-peers';
import type { ImpdDeps } from './impd-deps';
import type { WakeProxyAssembly } from './types';

interface ProxyUse {
  readonly mode: 'wake';
  readonly countAs: 'proxy';
  readonly isRequest: true;
  readonly signal: AbortSignal;
}

export interface ProxyDrivers
  extends Pick<ImpdDeps, 'proxyPorts'>, Pick<WakeProxyAssembly, 'readTailnetHost'> {
  readonly peers: ForwardedPeers;
  readonly openGuest: (
    target: CheckedTarget,
    use: ProxyUse,
  ) => ReturnType<WakeProxyAssembly['openGuest']>;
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

    // the ID picks the imp, and the label is only what an error calls it
    openGuest: (route, signal) =>
      drivers.openGuest(
        {
          kind: 'resolved',
          imp: { id: route.id, name: route.label, project: null },
          reference: route.label,
          ...(route.by !== undefined && { by: route.by }),
        },
        { mode: 'wake', countAs: 'proxy', isRequest: true, signal },
      ),
  };
}
