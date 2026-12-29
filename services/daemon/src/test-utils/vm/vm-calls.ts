import invariant from 'tiny-invariant';
import type { VmOperations } from '../../core/drivers/vm/types';
import { sendPing } from '../../vm/agent-client/send-agent-request';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { createVmFixture } from './create-vm-fixture';

type Fixture = ReturnType<typeof createVmFixture>;

// The lifecycle suites drive these calls at their own commit points. A parked
// claim, for example, cannot be sent twice.
type LifecycleStep =
  | 'configureBoot'
  | 'loadMemory'
  | 'waitForGuest'
  | 'waitForParkedGuest'
  | 'claimGuest'
  | 'claimParkedGuest'
  | 'checkMemory'
  | 'readDirtyTracking'
  | 'copyMemoryBase'
  | 'writeMemory'
  | 'finishMemory'
  | 'commitMemory';

type Driver = Fixture['driver'];

type ReplayCall =
  | keyof VmOperations
  | Exclude<keyof Driver['steps'], LifecycleStep>
  | keyof NonNullable<Driver['hotplug']>
  | Exclude<keyof Driver, 'steps' | 'scan' | 'stopVm' | 'hotplug'>;

const handle = buildFirecrackerHandle('v_reed');

export const VM_CALLS = {
  dialAgent: async (fixture: Fixture) => {
    const dial = fixture.driver.dialAgent(handle);

    const ping = await sendPing(fixture.dialAgent(dial));

    return ping.version.length > 0;
  },
  growDisk: (fixture: Fixture) => fixture.driver.growDisk(handle, 96 * 1024 * 1024),
  readGuestMemory: async (fixture: Fixture) => {
    const hotplug = fixture.driver.hotplug;

    invariant(hotplug);

    const reading = await hotplug.readGuestMemory(handle);

    return reading.totalMib > 0;
  },
  requestPluggedMib: (fixture: Fixture) => {
    const hotplug = fixture.driver.hotplug;

    invariant(hotplug);

    return hotplug.requestPluggedMib(handle, 32);
  },
  launch: (fixture: Fixture) => fixture.launch('v_reed'),
  inspect: (fixture: Fixture) => fixture.driver.inspect('v_reed'),
  listMemoryVMs: (fixture: Fixture) => fixture.driver.listMemoryVMs(),
  listVMs: (fixture: Fixture) => fixture.driver.listVMs(),
  pause: (fixture: Fixture) => fixture.driver.pause('v_reed'),
  resume: (fixture: Fixture) => fixture.driver.resume('v_reed'),
  stop: (fixture: Fixture) => fixture.driver.stop('v_reed', { isGraceful: false }),
} satisfies Record<ReplayCall, (fixture: Fixture) => Promise<unknown>>;
