import { expect, test } from 'bun:test';
import { pickDiskRefusal } from './pick-disk-refusal';

test('it accepts a header whose disk is the set disk and fits the ticket', () => {
  expect(pickDiskRefusal(4 * 1_048_576, 4 * 1_048_576, 4 * 1_048_576)).toBeNull();
});

test('it refuses a header whose disk differs from the length of the set disk', () => {
  expect(pickDiskRefusal(4 * 1_048_576, 3 * 1_048_576, 8 * 1_048_576)).toBeString();
});

test('it refuses a disk that rounds up to MiB past the ticket bytes', () => {
  expect(pickDiskRefusal(1_048_576 + 1, 1_048_576 + 1, 1_048_576 + 1)).toBeString();
});
