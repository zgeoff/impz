import { expect, test } from 'bun:test';
import { checkAccess, findDeclaredAccess } from '../../identity/auth/access-policy';
import type { Caller } from '../../platform/principal/caller';
import { decide } from '../../platform/principal/decide';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import { buildMockCaller } from './build-mock-caller';
import { buildMockImpAttributes } from './build-mock-imp-attributes';
import { buildMockPrincipal } from './build-mock-principal';
import { PARITY_PREFIX, PARITY_SECRET, readAccessParity } from './read-access-parity';

// decide() over a caller's legacy grants allows what checkAccess allows, for an imp inside the
// patterns and one outside. The only difference on purpose is the template add below.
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

// checkAccess refuses a template add, an image made from an imp, to every caller limited to some
// imps. decide() allows it when a grant reaches that imp.
test.each([
  { title: 'an imp the patterns reach', name: 'dev-a', decided: true },
  { title: 'an imp the patterns miss', name: 'prod-a', decided: false },
])('it differs from checkAccess on a template add from $title', async (row) => {
  const caller = buildMockCaller({
    scope: 'manage',
    imps: ['dev-*'],
    imageRefPrefix: PARITY_PREFIX,
  });

  const access = findDeclaredAccess({ access: { scope: 'manage', on: 'image' } });

  const principal = buildMockPrincipal({
    grants: toLegacyGrants(caller),
    imageRefPrefix: PARITY_PREFIX,
  });

  const readers = {
    readSecretGeneration: () => Promise.resolve(null),
    readImage: () => Promise.resolve(undefined),
  };

  const today = await checkAccess(access, caller, { name: 'dev-img', imp: row.name }, readers);

  const decision = decide({
    principal,
    scope: 'manage',
    target: {
      on: 'image',
      name: 'dev-img',
      ref: null,
      sourceImp: buildMockImpAttributes({ name: row.name }),
      held: false,
    },
    now: 1_000_000,
  });

  expect({ today: today === null, decided: decision.allowed }).toStrictEqual({
    today: false,
    decided: row.decided,
  });
});
