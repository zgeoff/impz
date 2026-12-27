import type { Config } from '../config';
import { deriveSlotAddress } from '../host-net/net/derive-slot-address';
import type { SlotPlan } from '../host-net/net/derive-slot-address';
import { createNetnsDevices } from '../host-net/net/netns-devices';
import { createTapDevices } from '../host-net/net/tap-devices';
import type { CommandRunner } from '../platform/process/command-runner';
import { startRealTimer } from '../platform/process/start-real-timer';
import type { ImpdDeps } from './impd-deps';
import { wireGuestNetwork } from './wire-guest-network';

export function createImpdNetwork(config: Config, deps: Readonly<ImpdDeps>, slotPlan: SlotPlan) {
  const run: CommandRunner = (argv, options) =>
    deps.runCommand(argv, { ...options, signal: AbortSignal.timeout(10_000) });

  const taps = deps.taps ?? createTapDevices(run);
  const netns = deps.netns ?? createNetnsDevices(run);

  const guestNetwork = wireGuestNetwork({
    db: deps.db,
    taps,
    findAddress: (slot) => deriveSlotAddress(slot, slotPlan),
    isJailed: config.jailerBin !== null,
    startTimer: deps.imps?.execStartTimer ?? startRealTimer,
    mintLeaseId: () => Bun.randomUUIDv7(),
    namespace:
      config.guestNetns === null
        ? null
        : {
            devices: netns,
            instance: config.guestNetns.instance,
            ports: {
              broker: config.brokerPort,
              resolver: config.egressDnsPort,
              hostTcp: config.hostTcpPorts,
            },
          },
  });

  return { taps, netns, guestNetwork };
}
