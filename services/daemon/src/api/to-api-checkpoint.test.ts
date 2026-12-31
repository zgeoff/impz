import { expect, test } from 'bun:test';
import { toApiCheckpoint } from './to-api-checkpoint';

test('it gives the label, the size and the disk in whole MiB', () => {
  const checkpoint = toApiCheckpoint({
    id: 'cp-1',
    label: 'clean',
    createdAt: new Date(1_800_000_000_000),
    sizeBytes: 10,
    diskBytes: 1_048_577,
  });

  expect(checkpoint).toStrictEqual({
    id: 'cp-1',
    createdAt: new Date(1_800_000_000_000),
    diskMib: 2,
    label: 'clean',
    sizeBytes: 10,
  });
});

test('it leaves out a missing label and size', () => {
  const checkpoint = toApiCheckpoint({
    id: 'cp-1',
    label: null,
    createdAt: new Date(1_800_000_000_000),
    sizeBytes: null,
    diskBytes: 1_048_576,
  });

  expect(checkpoint).toStrictEqual({
    id: 'cp-1',
    createdAt: new Date(1_800_000_000_000),
    diskMib: 1,
  });
});
