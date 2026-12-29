import { expect, test } from 'bun:test';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import type { TrustedIssuerRecord } from '../../../platform/db/list-trusted-issuers';
import { buildMockTrustedIssuerRecord } from '../../../test-utils/identity/build-mock-trusted-issuer-record';
import { pickTrustAction } from './pick-trust-action';
import type { TrustAction } from './pick-trust-action';

interface Scenario {
  readonly name: string;
  readonly stored: TrustedIssuerRecord[];
  readonly expected: TrustAction;
}

function setupTest() {
  const self = 'host:00000000000000000000000000000000';
  const peer = buildMockHostKey();
  const other = buildMockHostKey();

  const buildStored = (name: string, key = peer) =>
    buildMockTrustedIssuerRecord({ name, issuer: key.kid, keys: [key], createdAt: new Date(0) });

  const selfKey = buildMockHostKey({ kid: self });
  const selfIdentity = { issuer: self, keyX: selfKey.x };

  return { self, selfKey, selfIdentity, peer, other, buildStored };
}

test.each<[string, (ctx: ReturnType<typeof setupTest>) => Scenario]>([
  [
    'a name and issuer that are new',
    () => ({
      name: 'cobalt',
      stored: [],
      expected: { action: 'insert' },
    }),
  ],
  [
    'the same name, issuer and key stored',
    (ctx: ReturnType<typeof setupTest>) => ({
      name: 'cobalt',
      stored: [ctx.buildStored('cobalt')],
      expected: { action: 'unchanged', stored: ctx.buildStored('cobalt') },
    }),
  ],
  [
    'a name stored with another key',
    (ctx: ReturnType<typeof setupTest>) => ({
      name: 'cobalt',
      stored: [ctx.buildStored('cobalt', ctx.other)],
      expected: { action: 'conflict', stored: ctx.buildStored('cobalt', ctx.other) },
    }),
  ],
  [
    'an issuer stored under another name',
    (ctx: ReturnType<typeof setupTest>) => ({
      name: 'copper',
      stored: [ctx.buildStored('cobalt')],
      expected: { action: 'conflict', stored: ctx.buildStored('cobalt') },
    }),
  ],
  [
    'a new name and issuer beside other stored hosts',
    (ctx: ReturnType<typeof setupTest>) => ({
      name: 'copper',
      stored: [ctx.buildStored('cobalt', ctx.other)],
      expected: { action: 'insert' },
    }),
  ],
])('#pickTrustAction answers %s', (_label, scenario) => {
  const ctx = setupTest();
  const picked = scenario(ctx);

  expect(
    pickTrustAction(
      { name: picked.name, key: ctx.peer, url: null, isGrantsKept: false },
      picked.stored,
      ctx.selfIdentity,
    ),
  ).toStrictEqual(picked.expected);
});

test('#pickTrustAction refuses this host’s own issuer, whatever is stored', () => {
  const ctx = setupTest();

  expect(
    pickTrustAction(
      { name: 'self', key: ctx.selfKey, url: null, isGrantsKept: false },
      [],
      ctx.selfIdentity,
    ),
  ).toStrictEqual({
    action: 'self',
  });
});

test('#pickTrustAction refuses this host’s own key under another issuer', () => {
  const ctx = setupTest();
  const key = buildMockHostKey({ x: ctx.selfKey.x });

  expect(
    pickTrustAction({ name: 'copy', key, url: null, isGrantsKept: false }, [], ctx.selfIdentity),
  ).toStrictEqual({
    action: 'key-in-use',
    holder: null,
  });
});

test('#pickTrustAction refuses a key that is stored under another issuer', () => {
  const ctx = setupTest();
  const stored = ctx.buildStored('cobalt');
  const key = buildMockHostKey({ x: ctx.peer.x });

  expect(
    pickTrustAction(
      { name: 'copper', key, url: null, isGrantsKept: false },
      [stored],
      ctx.selfIdentity,
    ),
  ).toStrictEqual({
    action: 'key-in-use',
    holder: stored,
  });
});

test('#pickTrustAction answers a conflict for the same name, issuer and key under another URL', () => {
  const ctx = setupTest();

  const stored = buildMockTrustedIssuerRecord({
    ...ctx.buildStored('cobalt'),
    url: 'http://100.64.0.7:7070',
  });

  expect(
    pickTrustAction(
      { name: 'cobalt', key: ctx.peer, url: 'http://100.64.0.8:7070', isGrantsKept: false },
      [stored],
      ctx.selfIdentity,
    ),
  ).toStrictEqual({ action: 'conflict', stored });
});

test('#pickTrustAction leaves the same name, issuer, key and URL unchanged', () => {
  const ctx = setupTest();

  const stored = buildMockTrustedIssuerRecord({
    ...ctx.buildStored('cobalt'),
    url: 'http://100.64.0.7:7070',
  });

  expect(
    pickTrustAction(
      { name: 'cobalt', key: ctx.peer, url: 'http://100.64.0.7:7070', isGrantsKept: false },
      [stored],
      ctx.selfIdentity,
    ),
  ).toStrictEqual({ action: 'unchanged', stored });
});

test('#pickTrustAction updates the same name, issuer, key and URL under another isGrantsKept', () => {
  const ctx = setupTest();

  const stored = buildMockTrustedIssuerRecord({
    ...ctx.buildStored('cobalt'),
    isGrantsKept: false,
  });

  expect(
    pickTrustAction(
      { name: 'cobalt', key: ctx.peer, url: null, isGrantsKept: true },
      [stored],
      ctx.selfIdentity,
    ),
  ).toStrictEqual({ action: 'update', stored });
});
