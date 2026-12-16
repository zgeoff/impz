import { expect, test } from 'bun:test';
import { pickNamespaceAction } from './pick-namespace-action';

test.each([
  { kind: 'host-tap', isPresent: false, expected: 'move' },
  { kind: 'host-tap', isPresent: true, expected: 'move' },
  { kind: 'netns', isPresent: false, expected: 'build' },
  { kind: 'netns', isPresent: true, expected: 'keep' },
] as const)('#pickNamespaceAction picks $expected for a $kind lease, present $isPresent', (row) => {
  expect(pickNamespaceAction({ kind: row.kind }, row.isPresent)).toBe(row.expected);
});

test('#pickNamespaceAction refuses a datagram lease', () => {
  expect(() => pickNamespaceAction({ kind: 'datagram' }, false)).toThrow(/datagram/v);
});
