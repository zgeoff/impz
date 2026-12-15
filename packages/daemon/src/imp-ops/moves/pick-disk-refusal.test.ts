import { expect, test } from 'bun:test';
import { pickDiskRefusal } from './pick-disk-refusal';

test('it accepts a header whose disk is the set disk and fits the ticket', () => {
  expect(pickDiskRefusal(4 * 1_048_576, 4 * 1_048_576, 4 * 1_048_576)).toBeNull();
});

test('it refuses a header whose disk differs from the length of the set disk', () => {
  expect(pickDiskRefusal(4 * 1_048_576, 3 * 1_048_576, 8 * 1_048_576)).toBeString();
});

test.each([
  [6, 6],
  [1_048_576 + 4096, 1_048_576 + 4096],
  [6, 1_048_576],
])(
  'it accepts a disk of %i bytes that is no whole number of MiB for a ticket of %i bytes',
  (diskBytes, ticketDiskBytes) => {
    expect(pickDiskRefusal(diskBytes, diskBytes, ticketDiskBytes)).toBeNull();
  },
);

test('it refuses a disk that rounds up to more MiB than the ticket bytes round up to', () => {
  expect(pickDiskRefusal(2 * 1_048_576 + 1, 2 * 1_048_576 + 1, 2 * 1_048_576)).toBe(
    'the disk takes 3145728 bytes, over the 2097152 that the ticket allows',
  );
});
