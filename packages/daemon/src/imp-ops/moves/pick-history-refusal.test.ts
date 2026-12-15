import { expect, test } from 'bun:test';
import { pickHistoryRefusal } from './pick-history-refusal';

test.each([
  {
    case: 'no checkpoints for a ticket that counts none',
    diskBytes: [],
    ticket: { checkpoints: 0, max_checkpoint_disk_bytes: 0 },
    refusal: null,
  },
  {
    case: 'two checkpoints whose longest disk is the ticket’s longest',
    diskBytes: [4096, 8192],
    ticket: { checkpoints: 2, max_checkpoint_disk_bytes: 8192 },
    refusal: null,
  },
  {
    case: 'fewer checkpoints than the ticket counts',
    diskBytes: [4096],
    ticket: { checkpoints: 2, max_checkpoint_disk_bytes: 8192 },
    refusal: 'the header lists 1 checkpoints, and the ticket counts 2',
  },
  {
    case: 'checkpoints for a ticket that counts none',
    diskBytes: [4096],
    ticket: { checkpoints: 0, max_checkpoint_disk_bytes: 0 },
    refusal: 'the header lists 1 checkpoints, and the ticket counts 0',
  },
  {
    case: 'a checkpoint disk longer than the ticket allows',
    diskBytes: [4096, 8193],
    ticket: { checkpoints: 2, max_checkpoint_disk_bytes: 8192 },
    refusal: "a checkpoint's disk takes 8193 bytes, over the 8192 that the ticket allows",
  },
])('it answers $refusal for $case', (row) => {
  const checkpoints = row.diskBytes.map((diskBytes) => ({
    label: null,
    createdAt: new Date(0),
    diskBytes,
  }));

  expect(pickHistoryRefusal(checkpoints, row.ticket)).toBe(row.refusal);
});
