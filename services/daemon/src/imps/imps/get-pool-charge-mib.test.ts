import { expect, test } from 'bun:test';
import { getPoolChargeMib } from './get-pool-charge-mib';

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
