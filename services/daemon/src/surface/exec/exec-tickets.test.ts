import { expect, test } from 'bun:test';
import { createRevocations } from '../../services/access/auth/revocations';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { createExecTickets, isCallerLive } from './exec-tickets';

test('#issue keeps the principal that asked for the ticket', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const principal = buildMockPrincipal({ kind: 'dashboard' });
  const issued = tickets.issue('dev', principal);

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ impId: 'dev', principal });
});

test('#issue sets the ticket to expire 30 seconds after it is issued', () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockPrincipal());

  expect(issued.expiresAt).toStrictEqual(new Date(1_030_000));
});

test('#redeem opens a ticket only once', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockPrincipal());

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

  const issued = tickets.issue('dev', buildMockPrincipal());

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

  const principal = buildMockPrincipal();
  const issued = tickets.issue('dev', principal);

  clock.at = 1_029_999;

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ impId: 'dev', principal });
});

test('#redeem refuses a ticket with the right id and the wrong secret', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockPrincipal());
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

  tickets.issue('dev', buildMockPrincipal());

  const redeemed = await tickets.redeem('garbage');

  expect(redeemed).toBeNull();
});

test('#redeem refuses a ticket with an extra part', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = tickets.issue('dev', buildMockPrincipal());

  const redeemed = await tickets.redeem(`${issued.ticket}.extra`);

  expect(redeemed).toBeNull();
});

test('#redeem leaves the real ticket usable after a wrong guess', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const principal = buildMockPrincipal();
  const issued = tickets.issue('dev', principal);
  const id = issued.ticket.slice(0, issued.ticket.indexOf('.'));

  await tickets.redeem(`${id}.${Buffer.alloc(32).toString('base64url')}`);

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ impId: 'dev', principal });
});

test("#issue evicts a caller's own oldest ticket at its cap of 32", async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const principal = buildMockPrincipal();
  const first = tickets.issue('first', principal);

  for (let index = 0; index < 32; index++) {
    tickets.issue(`imp-${String(index)}`, principal);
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

  const principal = buildMockPrincipal();

  tickets.issue('first', principal);

  const issued = Array.from({ length: 32 }, (_, index) =>
    tickets.issue(`imp-${String(index)}`, principal),
  );

  const redeemed = await Promise.all(issued.map((ticket) => tickets.redeem(ticket.ticket)));

  expect(redeemed.map((holder) => holder?.impId)).toStrictEqual(
    Array.from({ length: 32 }, (_, index) => `imp-${String(index)}`),
  );
});

test("#issue never evicts another caller's ticket when one caller reaches its cap", async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const other = buildMockPrincipal({ kind: 'dashboard' });
  const kept = tickets.issue('other', other);
  const principal = buildMockPrincipal();

  for (let index = 0; index < 33; index++) {
    tickets.issue(`imp-${String(index)}`, principal);
  }

  const redeemed = await tickets.redeem(kept.ticket);

  expect(redeemed).toStrictEqual({ impId: 'other', principal: other });
});

test('#issue counts the tickets of an OAuth grant against the token that approved it', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const token = buildMockPrincipal({ credentialId: 'tok-1' });

  const grant = buildMockPrincipal({
    kind: 'oauth',
    id: { iss: 'host:test', sub: 'grant:g1' },
    credentialId: 'g1',
    revokedBy: ['g1', 'tok-1'],
  });

  const first = tickets.issue('first', token);

  for (let index = 0; index < 32; index++) {
    tickets.issue(`imp-${String(index)}`, grant);
  }

  const redeemed = await tickets.redeem(first.ticket);

  expect(redeemed).toBeNull();
});

test('#issue evicts the oldest ticket of any caller past its live ticket limit', async () => {
  const tickets = createExecTickets({
    now: () => 1_000_000,
    maxLiveTickets: 4,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const issued = Array.from({ length: 5 }, (_, index) =>
    tickets.issue(`imp-${String(index)}`, buildMockPrincipal()),
  );

  const redeemed = await Promise.all(issued.map((ticket) => tickets.redeem(ticket.ticket)));

  expect(redeemed.map((holder) => holder?.impId ?? null)).toStrictEqual([
    null,
    'imp-1',
    'imp-2',
    'imp-3',
    'imp-4',
  ]);
});

test('#redeem refuses a ticket whose token was removed', async () => {
  const removedTokenIds = new Set<string>();

  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: (principal) => !principal.revokedBy.some((id) => removedTokenIds.has(id)),
    readCurrent: (holder) => Promise.resolve(holder),
  });

  const principal = buildMockPrincipal({ credentialId: 'token-a' });
  const issued = tickets.issue('dev', principal);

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

  const issued = tickets.issue('dev', buildMockPrincipal());

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toBeNull();
});

test('#redeem gives the holder that the current read returns', async () => {
  const current = buildMockPrincipal({ display: 'now' });

  const tickets = createExecTickets({
    now: () => 1_000_000,
    isLive: () => true,
    readCurrent: (holder) => Promise.resolve({ impId: holder.impId, principal: current }),
  });

  const issued = tickets.issue('dev', buildMockPrincipal({ display: 'then' }));

  const redeemed = await tickets.redeem(issued.ticket);

  expect(redeemed).toStrictEqual({ impId: 'dev', principal: current });
});

test('#isCallerLive refuses a principal once any ID that ends it is revoked', () => {
  const revocations = createRevocations();

  const principal = buildMockPrincipal({
    credentialId: 'grant-a',
    revokedBy: ['grant-a', 'tok-a'],
    kind: 'oauth',
  });

  revocations.revoke('tok-a');

  expect(isCallerLive(revocations, principal)).toBe(false);
});

test('#isCallerLive refuses an OAuth grant once it is revoked', () => {
  const revocations = createRevocations();

  const principal = buildMockPrincipal({
    credentialId: 'grant-a',
    revokedBy: ['grant-a'],
    kind: 'oauth',
  });

  revocations.revoke('grant-a');

  expect(isCallerLive(revocations, principal)).toBe(false);
});

test('#isCallerLive keeps a sibling OAuth grant live when another grant is revoked', () => {
  const revocations = createRevocations();

  const principal = buildMockPrincipal({
    credentialId: 'grant-b',
    revokedBy: ['grant-b'],
    kind: 'oauth',
  });

  revocations.revoke('grant-a');

  expect(isCallerLive(revocations, principal)).toBe(true);
});

test('#isCallerLive keeps a principal that no ID ends live', () => {
  const revocations = createRevocations();
  const principal = buildMockPrincipal({ kind: 'dashboard' });

  expect(isCallerLive(revocations, principal)).toBe(true);
});
