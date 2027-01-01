import { expect, test } from 'bun:test';
import { buildMockImp } from '../test-utils/build-mock-imp';
import { buildMockImpResources } from '../test-utils/build-mock-imp-resources';
import { formatCpuUse, formatDiskUse, formatRelativeTime } from './format-relative-time';

test.each([
  [-12_000, '12s ago'],
  [-3 * 3_600_000, '3h ago'],
  [-2 * 86_400_000, '2d ago'],
  [90_000, 'in 1m'],
])('#formatRelativeTime reads a time %d ms from now as %s', (offsetMs, expected) => {
  const now = Date.parse('2026-10-02T12:00:00Z');

  expect(formatRelativeTime(new Date(now + offsetMs), now)).toBe(expected);
});

test('#formatCpuUse shows a dash for an imp with no sample', () => {
  expect(formatCpuUse(buildMockImp())).toBe('—');
});

test('#formatCpuUse rounds the sampled CPU of an imp without a limit', () => {
  const imp = buildMockImp({ resources: buildMockImpResources({ sample: { cpuPercent: 44.6 } }) });

  expect(formatCpuUse(imp)).toBe('45%');
});

test('#formatCpuUse shows the sampled CPU over the limit', () => {
  const imp = buildMockImp({
    resources: buildMockImpResources({ sample: { cpuPercent: 44.6 } }),
    cpu: { limit: 1.5, weight: 100 },
  });

  expect(formatCpuUse(imp)).toBe('45% / 1.5');
});

test('#formatDiskUse shows a dash over the disk size before a measurement', () => {
  expect(formatDiskUse(buildMockImp({ diskMib: 32_768 }))).toBe('— / 32.0 GiB');
});

test('#formatDiskUse shows what the disk takes over its size', () => {
  const imp = buildMockImp({
    diskMib: 32_768,
    diskUsage: { bytes: 1536 * 1024 * 1024, isUpperBound: false },
  });

  expect(formatDiskUse(imp)).toBe('1.5 GiB / 32.0 GiB');
});

test('#formatDiskUse marks an upper bound', () => {
  const imp = buildMockImp({
    diskMib: 32_768,
    diskUsage: { bytes: 1536 * 1024 * 1024, isUpperBound: true },
  });

  expect(formatDiskUse(imp)).toBe('≤1.5 GiB / 32.0 GiB');
});
