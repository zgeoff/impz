import { expect, test } from 'bun:test';
import { pickSourceRefusal } from './pick-source-refusal';

test.each([
  { state: 'running', hasMemory: true },
  { state: 'running', hasMemory: false },
  { state: 'sleeping', hasMemory: false },
  { state: 'stopped', hasMemory: false },
  { state: 'error', hasMemory: false },
] as const)('it lets a $state source be copied with memory $hasMemory', (row) => {
  expect(pickSourceRefusal(row.state, row.hasMemory)).toBeNull();
});

test.each([{ hasMemory: false }, { hasMemory: true }])(
  'it refuses a source that is still being created with memory $hasMemory',
  (row) => {
    expect(pickSourceRefusal('creating', row.hasMemory)).toStrictEqual({
      kind: 'refused',
      code: 'INVALID_STATE',
      message: 'cannot fork an imp that is creating (allowed: running, sleeping, stopped, error)',
      data: { state: 'creating', allowed: ['running', 'sleeping', 'stopped', 'error'] },
    });
  },
);

test.each(['sleeping', 'stopped', 'error'] as const)(
  'it refuses the memory of a source that is %s',
  (state) => {
    expect(pickSourceRefusal(state, true)).toStrictEqual({
      kind: 'refused',
      code: 'INVALID_STATE',
      message: 'a fork with memory needs a running imp: start it first, or fork its disk',
      data: { state, allowed: ['running'] },
    });
  },
);
