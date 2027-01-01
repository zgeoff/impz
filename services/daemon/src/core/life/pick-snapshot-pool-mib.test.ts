import { expect, test } from 'bun:test';
import { pickSnapshotPoolMib } from './pick-snapshot-pool-mib';

test.each([
  {
    title: 'the mapped slots of a settled guest',
    memory: { pluggedMib: 128, requestedMib: 128 },
    mappedMib: 512,
    expected: 512,
  },
  {
    title: 'the whole region while the guest still plugs',
    memory: { pluggedMib: 128, requestedMib: 256 },
    mappedMib: 512,
    expected: 1024,
  },
  {
    title: 'the whole region for a guest that cannot be read',
    memory: null,
    mappedMib: 512,
    expected: 1024,
  },
  {
    title: 'the whole region where the mapped size is unknown',
    memory: { pluggedMib: 128, requestedMib: 128 },
    mappedMib: null,
    expected: 1024,
  },
  {
    title: 'the whole region where the mapped size misses plugged memory',
    memory: { pluggedMib: 256, requestedMib: 256 },
    mappedMib: 256,
    expected: 1024,
  },
])('it picks $title', (row) => {
  const snapshotMib = pickSnapshotPoolMib({
    wholeMib: 1024,
    baseMib: 256,
    memory: row.memory,
    mappedMib: row.mappedMib,
  });

  expect(snapshotMib).toBe(row.expected);
});
