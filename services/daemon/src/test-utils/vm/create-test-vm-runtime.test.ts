import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { readGroupRecord } from '../../vm/backends/firecracker/group-record';
import { createTestVmRuntime } from './create-test-vm-runtime';

test('it boots and sleeps a stub VM, which leaves a memory on disk', async () => {
  const fake = buildStubVmm();
  const ctx = createTestVmRuntime({ runner: () => fake.startGeneration() });

  const paths = await ctx.sleepVM();

  expect(existsSync(paths.memFile)).toBeTrue();
});

test('it writes the group record of a VM that its handle names', () => {
  const ctx = createTestVmRuntime();
  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  expect(readGroupRecord(ctx.findPaths('dev'))?.vmId).toBe(handle.vmId);
});
