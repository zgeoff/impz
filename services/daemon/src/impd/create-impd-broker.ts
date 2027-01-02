import { deriveSlotAddress } from '../core/drivers/network/derive-slot-address';
import type { SlotPlan } from '../core/drivers/network/derive-slot-address';
import type { LoggedDatabase } from '../core/events/open-imp-database';
import type { GuestNetwork } from '../core/life/leases/types';
import type { BrokerConfig } from '../features/credential-broker/broker-config';
import { createBroker } from '../features/credential-broker/broker-service';
import type { BrokerDeps, BrokerService } from '../features/credential-broker/broker-service';
import { runBundleInstall } from '../features/credential-broker/guest/guest-trust';
import type { TunnelRules } from '../features/credential-broker/types';
import { openUpstreamSocket } from '../platform/http/open-upstream-socket';
import type { SendWithCA } from '../platform/http/send-with-ca';
import { startRealTimer } from '../platform/process/start-real-timer';
import { createTunnelRules } from '../services/network-policy/create-tunnel-rules';
import { openExecStream } from '../vm/agent-client/exec-stream';
import { buildImpdLog } from './build-impd-log';

export interface ImpdBrokerDeps
  extends
    Pick<
      BrokerDeps,
      | 'ca'
      | 'dialTunnel'
      | 'imps'
      | 'now'
      | 'readPolicy'
      | 'resolveUpstream'
      | 'secrets'
      | 'storage'
      | 'timer'
    >,
    Partial<Pick<BrokerDeps, 'fetch' | 'installBundle'>>,
    Partial<Pick<TunnelRules, 'resolveTunnelTarget'>>,
    Readonly<Parameters<typeof createTunnelRules>[0]> {
  readonly config: BrokerConfig & Pick<SlotPlan, 'subnet' | 'portBase'>;
  readonly db: Pick<LoggedDatabase, 'log'>;
  readonly sendWithCA: SendWithCA;
  readonly findLease: GuestNetwork['findLease'];
}

export function createImpdBroker(deps: ImpdBrokerDeps): BrokerService {
  const { db, reach, readRouteDevice, resolveTunnelTarget, sendWithCA, ...brokerDeps } = deps;
  const rules = createTunnelRules({ reach, readRouteDevice });

  return createBroker({
    ...brokerDeps,
    log: buildImpdLog('broker'),
    guestLog: buildImpdLog('imps'),
    fetch: deps.fetch ?? sendWithCA,
    installBundle:
      deps.installBundle ??
      ((dial, input) =>
        runBundleInstall(dial, input, { openExec: openExecStream, startTimer: startRealTimer })),
    openUpstreamSocket: (target, protocols, headers, options) =>
      openUpstreamSocket(target, protocols, headers, { ...options, startTimer: startRealTimer }),
    tunnels: {
      ...rules,
      ...(resolveTunnelTarget !== undefined && { resolveTunnelTarget }),
    },

    // with namespaces on, the lease has the address of the inside link, which the namespace maps to
    // the broker
    readGateway: (slot) =>
      deps.findLease({ slot })?.link.gateway ??
      deriveSlotAddress(slot, { subnet: deps.config.subnet, portBase: deps.config.portBase })
        .hostIp,
    recordSetupFailure: async (failure) => {
      await db.log.write(
        {
          ev: 'broker.setup-failed',
          impId: failure.impID,
          name: failure.name,
          reason: failure.reason,
        },
        deps.now(),
      );
    },
  });
}
