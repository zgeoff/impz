import { expect, test } from 'bun:test';
import { runInContainer } from '@impz/e2e-harness/instance';

test('it recovers Firecracker processes when the VM driver dies before or after each call', async () => {
  const result = await runInContainer([
    'sh',
    '-ec',
    'cd /src && test -f "$IMP_KERNEL" && test -f "$IMP_SYSTEM_DRIVE" && test -c /dev/kvm && VM_TEST_KERNEL="$IMP_KERNEL" VM_TEST_SYSTEM="$IMP_SYSTEM_DRIVE" bun test ./services/daemon/src/drivers/vm/create-vm-driver.test.ts',
  ]);

  expect(result.exitCode, result.stderr).toBe(0);
});
