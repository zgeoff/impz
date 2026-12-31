import { expect, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { buildSnapshotLines } from './build-snapshot-lines';

test('it gives each imp of a snapshot a line in the shape of an event', () => {
  const heron = buildMockImp({ name: 'tidy-heron' });
  const otter = buildMockImp({ name: 'quiet-otter' });

  const lines = buildSnapshotLines(
    { imps: [heron, otter], position: { after: 41, logId: 'log-a' } },
    new Date(1_800_000_000_000),
  );

  expect(lines).toStrictEqual([
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date(1_800_000_000_000),
      seq: 41,
      logId: 'log-a',
      ev: 'ImpAdded',
      reason: 'snapshot',
      imp: heron,
    },
    {
      // oxlint-disable-next-line id-length -- `v` is the event format's version field
      v: 1,
      at: new Date(1_800_000_000_000),
      seq: 41,
      logId: 'log-a',
      ev: 'ImpAdded',
      reason: 'snapshot',
      imp: otter,
    },
  ]);
});
