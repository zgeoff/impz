import { expect, test } from 'bun:test';
import { isArtifactHolder } from './is-artifact-holder';

test.each([
  { holder: 'imp:imp-a', expected: true },
  { holder: 'artifact:img-1', expected: true },
  { holder: 'pin:keep', expected: true },
  { holder: 'operation:op-1', expected: true },
  { holder: 'set:move/t1', expected: true },
  { holder: 'set:move/é', expected: true },
  { holder: 'set:', expected: false },
  { holder: 'set:\0', expected: false },
  { holder: 'set:move\0t1', expected: false },
  { holder: 'set:move\nt1', expected: false },
  { holder: 'set:move\u007Ft1', expected: false },
  { holder: 'set:move\u0085t1', expected: false },
  { holder: 'pin:', expected: false },
  { holder: 'imp', expected: false },
  { holder: 'owner:imp-a', expected: false },
  { holder: '', expected: false },
])('it answers $expected for the holder "$holder"', (row) => {
  expect(isArtifactHolder(row.holder)).toBe(row.expected);
});
