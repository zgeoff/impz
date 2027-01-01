import { expect, test } from 'bun:test';
import { readPeerStep } from './read-peer-step';

test.each([
  { path: '/move/check', step: 'check' },
  { path: '/move/open', step: 'open' },
  { path: '/move/accept', step: 'accept' },
  { path: '/move/done', step: 'done' },
  { path: '/move/drop', step: 'drop' },
  { path: '/move/set/index', step: 'index' },
  { path: '/move/set/blob/ab12', step: 'blob' },
  { path: '/move/other', step: undefined },
  { path: '/rpc/moves/list', step: undefined },
])('it names $path as the step $step', (row) => {
  const request = new Request(`http://100.100.0.1:7070${row.path}`, { method: 'POST' });

  expect(readPeerStep(request)).toBe(row.step);
});
