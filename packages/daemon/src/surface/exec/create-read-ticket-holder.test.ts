import { expect, test } from 'bun:test';
import { buildMockCaller } from '../../test-utils/identity/build-mock-caller';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { createReadTicketHolder } from './create-read-ticket-holder';

function setupTest() {
  const store = {
    callers: new Map<string, ReturnType<typeof buildMockCaller>>(),
    records: new Map<string, ReturnType<typeof buildMockImpRecord>>(),
  };

  const readTicketHolder = createReadTicketHolder({
    tokens: { findById: (id) => store.callers.get(id) ?? null },
    imps: { readImpRecord: (name) => Promise.resolve(store.records.get(name)) },
    hostId: 'host-1',
    now: () => 1_000_000,
  });

  return { store, readTicketHolder };
}

test('it gives the holder the caller as its token stands now', async () => {
  const ctx = setupTest();
  const issuedTo = buildMockCaller({ tokenId: 'token-a', scope: 'exec', imps: ['dev-*'] });
  const current = buildMockCaller({ tokenId: 'token-a', scope: 'exec', imps: ['dev-*', 'box'] });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', caller: issuedTo });

  expect(holder).toStrictEqual({ name: 'dev-a', caller: current });
});

test('it refuses a ticket once the grant of its token no longer covers the imp', async () => {
  const ctx = setupTest();
  const issuedTo = buildMockCaller({ tokenId: 'token-a', scope: 'exec', imps: ['dev-*'] });
  const current = buildMockCaller({ tokenId: 'token-a', scope: 'exec', imps: ['prod-*'] });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', caller: issuedTo });

  expect(holder).toBeNull();
});

test('it refuses a ticket once the scope of its token drops below exec', async () => {
  const ctx = setupTest();
  const issuedTo = buildMockCaller({ tokenId: 'token-a', scope: 'exec', imps: null });
  const current = buildMockCaller({ tokenId: 'token-a', scope: 'read', imps: null });

  ctx.store.callers.set('token-a', current);
  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', caller: issuedTo });

  expect(holder).toBeNull();
});

test('it refuses a ticket for an imp that no longer exists, though the grant covers its name', async () => {
  const ctx = setupTest();
  const caller = buildMockCaller({ tokenId: 'token-a', scope: 'exec', imps: ['dev-*'] });

  ctx.store.callers.set('token-a', caller);

  const holder = await ctx.readTicketHolder({ name: 'dev-gone', caller });

  expect(holder).toBeNull();
});

test('it refuses a ticket whose token is gone', async () => {
  const ctx = setupTest();
  const caller = buildMockCaller({ tokenId: 'token-a', scope: 'exec', imps: null });

  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', caller });

  expect(holder).toBeNull();
});

test('it keeps the caller of a ticket that has no token', async () => {
  const ctx = setupTest();
  const caller = buildMockCaller({ kind: 'dashboard', tokenId: null, scope: 'exec', imps: null });

  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));

  const holder = await ctx.readTicketHolder({ name: 'dev-a', caller });

  expect(holder).toStrictEqual({ name: 'dev-a', caller });
});

test('it keeps the grant of an OAuth caller that its approving token stands behind', async () => {
  const ctx = setupTest();
  const approver = buildMockCaller({ tokenId: 'token-a', scope: 'manage', imps: null });

  const caller = buildMockCaller({
    kind: 'oauth',
    tokenId: 'token-a',
    grantId: 'grant-1',
    scope: 'exec',
    imps: ['dev-*'],
  });

  ctx.store.callers.set('token-a', approver);
  ctx.store.records.set('dev-a', buildMockImpRecord({ name: 'dev-a' }));
  ctx.store.records.set('prod', buildMockImpRecord({ name: 'prod' }));

  const inside = await ctx.readTicketHolder({ name: 'dev-a', caller });
  const outside = await ctx.readTicketHolder({ name: 'prod', caller });

  expect(inside).toStrictEqual({ name: 'dev-a', caller });
  expect(outside).toBeNull();
});
