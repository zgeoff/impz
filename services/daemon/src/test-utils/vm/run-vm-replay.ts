import { createVmFixture } from './create-vm-fixture';
import { killVmDriver } from './kill-vm-driver';
import { VM_CALLS } from './vm-calls';

export async function runVmReplay(
  directory: string,
  kernel: string,
  call: keyof typeof VM_CALLS,
  afterEffect?: () => void,
) {
  await killVmDriver(directory, kernel, call, 'before');
  await killVmDriver(directory, kernel, call, 'after');

  afterEffect?.();
  const fixture = createVmFixture(directory, kernel);

  const first = await VM_CALLS[call](fixture);
  const second = await VM_CALLS[call](fixture);

  return { first, second, phase: await fixture.driver.inspect('v_reed') };
}
