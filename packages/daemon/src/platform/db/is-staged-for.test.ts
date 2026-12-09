import { expect, test } from 'bun:test';
import { isStagedFor } from './is-staged-for';

test.each([
  ['its own staged copy', { moveState: 'receiving', moveTicketId: 't1' }, true],
  ['a staged copy that records no ticket', { moveState: 'receiving', moveTicketId: null }, true],
  ["another ticket's staged copy", { moveState: 'receiving', moveTicketId: 't2' }, false],
  ['a committed imp', { moveState: null, moveTicketId: 't1' }, false],
  ['no imp', undefined, false],
] as const)('#isStagedFor answers for %s', (_label, imp, expected) => {
  expect(isStagedFor(imp, 't1')).toBe(expected);
});
