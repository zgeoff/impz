import { expect, test } from 'bun:test';
import { findElasticPoolMib, getPoolChargeMib } from './get-pool-charge-mib';

test.each([
  { memoryMib: 512, maxMemoryMib: 512, hugePages: '2M', expected: 512 },
  { memoryMib: 256, maxMemoryMib: 1024, hugePages: '2M', expected: 1024 },
  { memoryMib: 256, maxMemoryMib: 300, hugePages: '2M', expected: 384 },
  { memoryMib: 256, maxMemoryMib: 1024, hugePages: 'Transparent', expected: 0 },
  { memoryMib: 256, maxMemoryMib: 1024, hugePages: 'None', expected: 0 },
  { memoryMib: 256, maxMemoryMib: 1024, hugePages: null, expected: 0 },
] as const)(
  'it charges $expected MiB for $memoryMib MiB growing to $maxMemoryMib MiB on $hugePages pages',
  (row) => {
    expect(getPoolChargeMib(row, row.hugePages)).toBe(row.expected);
  },
);

test.each([
  { title: 'base and plugged', maxMemoryMib: 1024, pluggedMib: 128, expected: 384 },
  { title: 'the whole charge for an unsaved size', maxMemoryMib: 1024, expected: 1024 },
  { title: 'nothing for a fixed VM', maxMemoryMib: 256, pluggedMib: 0 },
])('#findElasticPoolMib answers $title', (row) => {
  expect(
    findElasticPoolMib({ memoryMib: 256, maxMemoryMib: row.maxMemoryMib }, '2M', row.pluggedMib),
  ).toBe(row.expected);
});
