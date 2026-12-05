import { expect, test } from 'bun:test';
import { createRevocations } from '../../identity/auth/revocations';
import { buildMockAuthenticated } from '../../test-utils/identity/build-mock-authenticated';
import { createExecTickets, isCallerLive } from './exec-tickets';

test('#issue keeps the caller that asked for the ticket', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const authenticated = buildMockAuthenticated({ kind: 'dashboard' });
  const issued = tickets.issue('dev', authenticated);

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ name: 'dev', ...authenticated });
});

test('#issue sets the ticket to expire 30 seconds after it is issued', () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockAuthenticated());

  expect(issued.expiresAt).toStrictEqual(new Date(1_030_000));
});

test('#redeem opens a ticket only once', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockAuthenticated());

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

  const issued = tickets.issue('dev', buildMockAuthenticated());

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

  const authenticated = buildMockAuthenticated();
  const issued = tickets.issue('dev', authenticated);

  clock.at = 1_029_999;

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ name: 'dev', ...authenticated });
});

test('#redeem refuses a ticket with the right id and the wrong secret', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockAuthenticated());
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

  tickets.issue('dev', buildMockAuthenticated());

  const redeemed = await tickets.redeem('garbage');

  expect(redeemed).toBeNull();
});

test('#redeem refuses a ticket with an extra part', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockAuthenticated());

  const redeemed = await tickets.redeem(`${issued.ticket}.extra`);

  expect(redeemed).toBeNull();
});

test('#redeem leaves the real ticket usable after a wrong guess', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const authenticated = buildMockAuthenticated();
  const issued = tickets.issue('dev', authenticated);
  const id = issued.ticket.slice(0, issued.ticket.indexOf('.'));

  await tickets.redeem(`${id}.${Buffer.alloc(32).toString('base64url')}`);

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ name: 'dev', ...authenticated });
});

test("#issue evicts a caller's own oldest ticket at its cap of 32", async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const authenticated = buildMockAuthenticated();
  const first = tickets.issue('first', authenticated);

  for (let index = 0; index < 32; index++) {
    tickets.issue(`imp-${String(index)}`, authenticated);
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

  const authenticated = buildMockAuthenticated();

  tickets.issue('first', authenticated);

  const issued = Array.from({ length: 32 }, (_, index) =>
    tickets.issue(`imp-${String(index)}`, authenticated),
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

  const other = buildMockAuthenticated({ kind: 'dashboard' });
  const kept = tickets.issue('other', other);
  const authenticated = buildMockAuthenticated();

  for (let index = 0; index < 33; index++) {
    tickets.issue(`imp-${String(index)}`, authenticated);
  }

  const redeemed = await tickets.redeem(kept.ticket);

  expect(redeemed).toStrictEqual({ name: 'other', ...other });
});

test('#issue evicts the oldest ticket of any caller past 1024 live tickets', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const first = tickets.issue('first', buildMockAuthenticated());

  for (let index = 0; index < 1024; index++) {
    tickets.issue(`imp-${String(index)}`, buildMockAuthenticated());
  }

  const redeemed = await tickets.redeem(first.ticket);

  expect(redeemed).toBeNull();
});

test('#redeem refuses a ticket whose token was removed', async () => {
  const removedTokenIds = new Set<string>();

  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: (principal) => !principal.revokedBy.some((id) => removedTokenIds.has(id)),
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const authenticated = buildMockAuthenticated({ tokenId: 'token-a' });
  const issued = tickets.issue('dev', authenticated);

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

  const issued = tickets.issue('dev', buildMockAuthenticated());

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toBeNull();
});

test('#redeem gives the holder that the current read returns', async () => {
  const current = buildMockAuthenticated({ name: 'now' });

  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve({ name: holder.name, ...current }),
  });

  const issued = tickets.issue('dev', buildMockAuthenticated({ name: 'then' }));

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ name: 'dev', ...current });
});

test('#isCallerLive refuses a principal once any ID that ends it is revoked', () => {
  const revocations = createRevocations();

  const authenticated = buildMockAuthenticated({
    kind: 'oauth',
    grantId: 'grant-a',
    tokenId: 'tok-a',
  });

  revocations.revoke('tok-a');

  expect(isCallerLive(revocations, authenticated.principal)).toBe(false);
});

test('#isCallerLive refuses an OAuth grant once it is revoked', () => {
  const revocations = createRevocations();

  const authenticated = buildMockAuthenticated({
    kind: 'oauth',
    grantId: 'grant-a',
    tokenId: null,
  });

  revocations.revoke('grant-a');

  expect(isCallerLive(revocations, authenticated.principal)).toBe(false);
});

test('#isCallerLive keeps a sibling OAuth grant live when another grant is revoked', () => {
  const revocations = createRevocations();

  const authenticated = buildMockAuthenticated({
    kind: 'oauth',
    grantId: 'grant-b',
    tokenId: null,
  });

  revocations.revoke('grant-a');

  expect(isCallerLive(revocations, authenticated.principal)).toBe(true);
});

test('#isCallerLive keeps a principal that no ID ends live', () => {
  const revocations = createRevocations();
  const authenticated = buildMockAuthenticated({ kind: 'dashboard', tokenId: null });

  expect(isCallerLive(revocations, authenticated.principal)).toBe(true);
});
