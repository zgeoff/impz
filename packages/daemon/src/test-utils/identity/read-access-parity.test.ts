import { expect, test } from 'bun:test';
import type { Caller } from '../../platform/principal/caller';
import { PARITY_PREFIX, PARITY_SECRET, readAccessParity } from './read-access-parity';

// The middleware's check allows and refuses as the pattern check before grants did, in allowed and
// in reason, for calls inside the patterns and outside them. An imp outside the patterns fails as
// not found, and that is the one difference.
test.each<{ title: string; caller: Partial<Caller> }>([
  { title: 'all imps at read', caller: { scope: 'read', imps: null } },
  { title: 'all imps at exec', caller: { scope: 'exec', imps: null } },
  { title: 'all imps at manage', caller: { scope: 'manage', imps: null } },
  {
    title: 'a name pattern at read',
    caller: { scope: 'read', imps: ['dev-*'], imageRefPrefix: PARITY_PREFIX },
  },
  {
    title: 'a name pattern at exec',
    caller: { scope: 'exec', imps: ['dev-*'], imageRefPrefix: PARITY_PREFIX },
  },
  {
    title: 'a name pattern at manage',
    caller: { scope: 'manage', imps: ['dev-*'], imageRefPrefix: PARITY_PREFIX },
  },
  {
    title: 'the pattern * at manage',
    caller: { scope: 'manage', imps: ['*'], imageRefPrefix: PARITY_PREFIX },
  },
  {
    title: 'the pattern * at read',
    caller: { scope: 'read', imps: ['*'], imageRefPrefix: PARITY_PREFIX },
  },
  { title: 'a name pattern with no image prefix', caller: { scope: 'manage', imps: ['dev-*'] } },
  {
    title: 'a grantable caller on a pattern',
    caller: {
      scope: 'manage',
      imps: ['dev-*'],
      imageRefPrefix: PARITY_PREFIX,
      grantable: [PARITY_SECRET],
    },
  },
  {
    title: 'a grantable caller on all imps',
    caller: { scope: 'manage', imps: null, grantable: [PARITY_SECRET] },
  },
  {
    title: 'an oauth caller on a pattern',
    caller: { kind: 'oauth', scope: 'manage', imps: ['dev-*'] },
  },
  { title: 'an oauth caller on all imps', caller: { kind: 'oauth', scope: 'manage', imps: null } },
  {
    title: 'a service caller on a pattern',
    caller: { kind: 'service', scope: 'manage', imps: ['dev-*'] },
  },
  {
    title: 'a service caller on all imps',
    caller: { kind: 'service', scope: 'manage', imps: null },
  },
])('#readAccessParity finds no difference for $title', async (row) => {
  const mismatches = await readAccessParity(row.caller);

  expect(mismatches).toStrictEqual([]);
});
