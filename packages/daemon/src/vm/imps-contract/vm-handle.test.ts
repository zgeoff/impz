import { expect, test } from 'bun:test';
import { buildFirecrackerHandle, buildVmId } from './vm-handle';

test('#buildVmId prefixes the ID with v_', () => {
  expect(buildVmId()).toMatch(/^v_[0-9a-f]{32}$/u);
});

test('#buildVmId never repeats an ID', () => {
  const ids = Array.from({ length: 100 }, () => buildVmId());

  expect(new Set(ids).size).toBe(100);
});

test('#buildFirecrackerHandle names the Firecracker VM', () => {
  expect(buildFirecrackerHandle('v_abc')).toStrictEqual({ vmm: 'firecracker', vmId: 'v_abc' });
});
