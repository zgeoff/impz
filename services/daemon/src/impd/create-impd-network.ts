import type { Config } from '../config';
import { deriveSlotAddress } from '../core/drivers/network/derive-slot-address';
import type { SlotPlan } from '../core/drivers/network/derive-slot-address';
import type { StartHookCalls } from '../core/life/hooks/types';
import { createNetnsDevices } from '../drivers/network/create-netns-devices';
import { createTapDevices } from '../drivers/network/create-tap-devices';
import type { CommandRunner } from '../platform/process/command-runner';
import type { ImpdDeps } from './impd-deps';
import { wireGuestNetwork } from './wire-guest-network';

export function createImpdNetwork(
  config: Config,
  deps: Readonly<ImpdDeps>,
  slotPlan: SlotPlan,
  startHooks: Pick<StartHookCalls, 'runAfterSlotFreed'>,
) {
  const run: CommandRunner = (argv, options) =>
    deps.runCommand(argv, { ...options, signal: AbortSignal.timeout(10_000) });

  const taps = deps.taps ?? createTapDevices(run);
  const netns = deps.netns ?? createNetnsDevices(run);

  const guestNetwork = wireGuestNetwork({
    db: deps.db,
    taps,
    findAddress: (slot) => deriveSlotAddress(slot, slotPlan),
    isJailed: config.jailerBin !== null,
    background: deps.background,
    runAfterSlotFreed: startHooks.runAfterSlotFreed,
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
