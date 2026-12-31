import { expect, test } from 'bun:test';
import type { Principal } from '../../platform/caller/types';
import { findTokenID } from './find-token-id';

test.each<{ kind: Principal['kind']; expected: string | null }>([
  { kind: 'token', expected: 'cred-1' },
  { kind: 'dashboard', expected: 'cred-1' },
  { kind: 'ssh', expected: null },
  { kind: 'tailnet', expected: null },
  { kind: 'oauth', expected: null },
  { kind: 'service', expected: null },
])('#findTokenID answers $expected for a $kind principal', (row) => {
  expect(findTokenID({ kind: row.kind, credentialId: 'cred-1' })).toBe(row.expected);
});
