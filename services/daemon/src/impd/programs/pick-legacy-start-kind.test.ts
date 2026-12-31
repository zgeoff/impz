import { expect, test } from 'bun:test';
import { pickLegacyStartKind } from './pick-legacy-start-kind';

test.each([
  { request: {}, kind: 'program' },
  { request: { session: 'main' }, kind: 'session' },
  { request: { outer: true }, kind: 'agent' },
  { request: { outer: true, session: 'main' }, kind: 'agent' },
])('it starts a $kind for $request', (row) => {
  expect(pickLegacyStartKind(row.request)).toBe(row.kind);
});
