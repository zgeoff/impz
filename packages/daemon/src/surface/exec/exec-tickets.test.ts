import { expect, test } from 'bun:test';
import { createRevocations } from '../../identity/auth/revocations';
import { buildMockCaller } from '../../test-utils/identity/build-mock-caller';
import { createExecTickets, isCallerLive } from './exec-tickets';

test('#issue keeps the caller that asked for the ticket', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const caller = buildMockCaller({ kind: 'dashboard' });
  const issued = tickets.issue('dev', caller);

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ name: 'dev', caller });
});

test('#issue sets the ticket to expire 30 seconds after it is issued', () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockCaller());

  expect(issued.expiresAt).toStrictEqual(new Date(1_030_000));
});

test('#redeem opens a ticket only once', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockCaller());

  await tickets.redeem(issued.ticket);

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toBeNull();
});

test('#redeem refuses a ticket 30 seconds after it was issued', async () => {
  const clock = { at: 1_000_000 };

  const tickets = createExecTickets({
    now: () => clock.at,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockCaller());

  clock.at = 1_030_000;

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toBeNull();
});

test('#redeem opens a ticket just before it expires', async () => {
  const clock = { at: 1_000_000 };

  const tickets = createExecTickets({
    now: () => clock.at,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const caller = buildMockCaller();
  const issued = tickets.issue('dev', caller);

  clock.at = 1_029_999;

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ name: 'dev', caller });
});

test('#redeem refuses a ticket with the right id and the wrong secret', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockCaller());
  const id = issued.ticket.slice(0, issued.ticket.indexOf('.'));

  const redeemed = await tickets.redeem(`${id}.${Buffer.alloc(32).toString('base64url')}`);

  expect(redeemed).toBeNull();
});

test('#redeem refuses a ticket with no secret part', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  tickets.issue('dev', buildMockCaller());

  const redeemed = await tickets.redeem('garbage');

  expect(redeemed).toBeNull();
});

test('#redeem refuses a ticket with an extra part', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockCaller());

  const redeemed = await tickets.redeem(`${issued.ticket}.extra`);

  expect(redeemed).toBeNull();
});

test('#redeem leaves the real ticket usable after a wrong guess', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const caller = buildMockCaller();
  const issued = tickets.issue('dev', caller);
  const id = issued.ticket.slice(0, issued.ticket.indexOf('.'));

  await tickets.redeem(`${id}.${Buffer.alloc(32).toString('base64url')}`);

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ name: 'dev', caller });
});

test("#issue evicts a caller's own oldest ticket at its cap of 32", async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const caller = buildMockCaller();
  const first = tickets.issue('first', caller);

  for (let index = 0; index < 32; index++) {
    tickets.issue(`imp-${String(index)}`, caller);
  }

  const redeemed = await tickets.redeem(first.ticket);

  expect(redeemed).toBeNull();
});

test("#issue keeps a caller's 32 newest tickets at its cap", async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const caller = buildMockCaller();

  tickets.issue('first', caller);

  const issued = Array.from({ length: 32 }, (_, index) =>
    tickets.issue(`imp-${String(index)}`, caller),
  );

  const redeemed = await Promise.all(issued.map((ticket) => tickets.redeem(ticket.ticket)));

  expect(redeemed.map((holder) => holder?.name)).toStrictEqual(
    Array.from({ length: 32 }, (_, index) => `imp-${String(index)}`),
  );
});

test("#issue never evicts another caller's ticket when one caller reaches its cap", async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const other = buildMockCaller({ kind: 'dashboard' });
  const kept = tickets.issue('other', other);
  const caller = buildMockCaller();

  for (let index = 0; index < 33; index++) {
    tickets.issue(`imp-${String(index)}`, caller);
  }

  const redeemed = await tickets.redeem(kept.ticket);

  expect(redeemed).toStrictEqual({ name: 'other', caller: other });
});

test('#issue evicts the oldest ticket of any caller past 1024 live tickets', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const first = tickets.issue('first', buildMockCaller());

  for (let index = 0; index < 1024; index++) {
    tickets.issue(`imp-${String(index)}`, buildMockCaller());
  }

  const redeemed = await tickets.redeem(first.ticket);

  expect(redeemed).toBeNull();
});

test('#redeem refuses a ticket whose token was removed', async () => {
  const removedTokenIds = new Set<string>();

  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: (caller) => caller.tokenId === null || !removedTokenIds.has(caller.tokenId),
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const caller = buildMockCaller({ tokenId: 'token-a' });
  const issued = tickets.issue('dev', caller);

  removedTokenIds.add('token-a');

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toBeNull();
});

test('#redeem refuses a ticket once its caller no longer covers the imp', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: () => Promise.resolve(null),
  });

  const issued = tickets.issue('dev', buildMockCaller());

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toBeNull();
});

test('#redeem gives the holder that the current read returns', async () => {
  const current = buildMockCaller({ name: 'now' });

  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve({ name: holder.name, caller: current }),
  });

  const issued = tickets.issue('dev', buildMockCaller({ name: 'then' }));

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ name: 'dev', caller: current });
});

test('#isCallerLive refuses an OAuth grant once it is revoked', () => {
  const revocations = createRevocations();
  const grant = buildMockCaller({ kind: 'oauth', grantId: 'grant-a' });

  revocations.revoke('grant-a');

  expect(isCallerLive({ findById: () => grant }, revocations, grant)).toBe(false);
});

test('#isCallerLive keeps a sibling OAuth grant live when another grant is revoked', () => {
  const revocations = createRevocations();
  const sibling = buildMockCaller({ kind: 'oauth', grantId: 'grant-b' });

  revocations.revoke('grant-a');

  expect(isCallerLive({ findById: () => sibling }, revocations, sibling)).toBe(true);
});

test('#isCallerLive refuses an OAuth grant once its token is gone', () => {
  const revocations = createRevocations();
  const grant = buildMockCaller({ kind: 'oauth', grantId: 'grant-b' });

  expect(isCallerLive({ findById: () => null }, revocations, grant)).toBe(false);
});

test('#isCallerLive keeps a caller with no token and no grant live', () => {
  const revocations = createRevocations();
  const caller = buildMockCaller({ kind: 'dashboard', tokenId: null });

  expect(isCallerLive({ findById: () => null }, revocations, caller)).toBe(true);
});
