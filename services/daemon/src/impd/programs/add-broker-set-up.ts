import type { BrokerService } from '../../features/credential-broker/broker-service';
import type { StartTimer } from '../../platform/process/start-timer';
import type { Programs } from './types';

interface BrokerSetUpParts {
  readonly prepareGuest: BrokerService['prepareGuest'];
  readonly startTimer: StartTimer;
}

// Gives each program the variables of the broker. The broker starts after the programs are made.
export function addBrokerSetUp(
  programs: Pick<Programs, 'addSetUp'>,
  parts: BrokerSetUpParts,
): void {
  programs.addSetUp({
    refusal: 'BROKER_NOT_READY',
    whenNone: 'the imp has no grant, so the broker has nothing for it; grant it a secret first',
    prepare: (guest, signal) =>
      parts.prepareGuest({ ...guest.imp, vmId: guest.vmID }, guest.dial, signal),
    startTimer: parts.startTimer,
  });
}
