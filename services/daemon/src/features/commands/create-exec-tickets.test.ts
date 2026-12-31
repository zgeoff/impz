import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../core/tables/types';
import type { Principal } from '../../platform/caller/types';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { isSameDigest } from '../../platform/secrets/is-same-digest';
import { mintOpaqueToken } from '../../platform/secrets/mint-opaque-token';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { createExecTickets } from './create-exec-tickets';

function setupTest(options: { maxLiveTickets?: number } = {}) {
  const clock = { atMs: 1_000_000 };

  const tickets = createExecTickets({
    ...options,
    nowMs: () => clock.atMs,
    secrets: {
      mint: () => {
        const minted = mintOpaqueToken('');

        return { id: minted.id, text: minted.text, hash: hashSecret(minted.secret) };
      },
      parse: (text) => {
        const parsed = parseOpaqueToken('', text);

        return parsed === null ? null : { id: parsed.id, hash: hashSecret(parsed.secret) };
      },
      isSame: isSameDigest,
    },
  });

  return {
    clock,
    tickets,
    issue: (id: string, principal: Principal = buildMockPrincipal()) =>
      tickets.issue(toTagged<ImpID>(id), { principal, ended: new AbortController().signal }),
  };
}

test('#issue keeps the caller that asked for the ticket', () => {
  const ctx = setupTest();

  const caller = {
    principal: buildMockPrincipal({ kind: 'dashboard' }),
    ended: new AbortController().signal,
  };

  const issued = ctx.tickets.issue(toTagged<ImpID>('dev'), caller);

  expect(ctx.tickets.redeem(issued.ticket)).toStrictEqual({
    impID: toTagged<ImpID>('dev'),
    caller,
  });
});

test('#issue sets the ticket to expire 30 seconds after it is issued', () => {
  const ctx = setupTest();

  expect(ctx.issue('dev').expiresAt).toStrictEqual(new Date(1_030_000));
});

test('#issue ends a ticket with its caller when the caller expires within 30 seconds', () => {
  const ctx = setupTest();
  const issued = ctx.issue('dev', buildMockPrincipal({ kind: 'dashboard', expiresAt: 1_010_000 }));

  ctx.clock.atMs = 1_010_000;

  expect({
    expiresAt: issued.expiresAt,
    redeemed: ctx.tickets.redeem(issued.ticket),
  }).toStrictEqual({ expiresAt: new Date(1_010_000), redeemed: null });
});

test('#redeem opens a ticket only once', () => {
  const ctx = setupTest();
  const issued = ctx.issue('dev');

  ctx.tickets.redeem(issued.ticket);

  expect(ctx.tickets.redeem(issued.ticket)).toBeNull();
});

test('#redeem refuses a ticket 30 seconds after it was issued', () => {
  const ctx = setupTest();
  const issued = ctx.issue('dev');

  ctx.clock.atMs = 1_030_000;

  expect(ctx.tickets.redeem(issued.ticket)).toBeNull();
});

test('#redeem opens a ticket just before it expires', () => {
  const ctx = setupTest();
  const issued = ctx.issue('dev');

  ctx.clock.atMs = 1_029_999;

  expect(ctx.tickets.redeem(issued.ticket)?.impID).toBe(toTagged<ImpID>('dev'));
});

test('#redeem refuses a ticket with the right id and the wrong secret', () => {
  const ctx = setupTest();
  const issued = ctx.issue('dev');
  const id = issued.ticket.slice(0, issued.ticket.indexOf('.'));

  expect(ctx.tickets.redeem(`${id}.${Buffer.alloc(32).toString('base64url')}`)).toBeNull();
});

test('#redeem refuses a ticket with no secret part', () => {
  const ctx = setupTest();

  ctx.issue('dev');

  expect(ctx.tickets.redeem('garbage')).toBeNull();
});

test('#redeem refuses a ticket with an extra part', () => {
  const ctx = setupTest();
  const issued = ctx.issue('dev');

  expect(ctx.tickets.redeem(`${issued.ticket}.extra`)).toBeNull();
});

test('#redeem leaves the real ticket usable after a wrong guess', () => {
  const ctx = setupTest();
  const issued = ctx.issue('dev');
  const id = issued.ticket.slice(0, issued.ticket.indexOf('.'));

  ctx.tickets.redeem(`${id}.${Buffer.alloc(32).toString('base64url')}`);

  expect(ctx.tickets.redeem(issued.ticket)?.impID).toBe(toTagged<ImpID>('dev'));
});

test("#issue evicts a caller's own oldest ticket at its cap of 32", () => {
  const ctx = setupTest();
  const principal = buildMockPrincipal();
  const first = ctx.issue('first', principal);

  for (let index = 0; index < 32; index++) {
    ctx.issue(`imp-${String(index)}`, principal);
  }

  expect(ctx.tickets.redeem(first.ticket)).toBeNull();
});

test("#issue keeps a caller's 32 newest tickets at its cap", () => {
  const ctx = setupTest();
  const principal = buildMockPrincipal();

  ctx.issue('first', principal);

  const issued = Array.from({ length: 32 }, (_, index) =>
    ctx.issue(`imp-${String(index)}`, principal),
  );

  const redeemed = issued.map((ticket) => ctx.tickets.redeem(ticket.ticket)?.impID);

  expect(redeemed).toStrictEqual(
    Array.from({ length: 32 }, (_, index) => toTagged<ImpID>(`imp-${String(index)}`)),
  );
});

test("#issue never evicts another caller's ticket when one caller reaches its cap", () => {
  const ctx = setupTest();
  const kept = ctx.issue('other', buildMockPrincipal({ kind: 'dashboard' }));
  const principal = buildMockPrincipal();

  for (let index = 0; index < 33; index++) {
    ctx.issue(`imp-${String(index)}`, principal);
  }

  expect(ctx.tickets.redeem(kept.ticket)?.impID).toBe(toTagged<ImpID>('other'));
});

test('#issue counts the tickets of an OAuth grant against the token that approved it', () => {
  const ctx = setupTest();
  const token = buildMockPrincipal({ credentialId: 'tok-1' });

  const grant = buildMockPrincipal({
    kind: 'oauth',
    id: { iss: 'host:test', sub: 'grant:g1' },
    credentialId: 'g1',
    revokedBy: ['g1', 'tok-1'],
  });

  const first = ctx.issue('first', token);

  for (let index = 0; index < 32; index++) {
    ctx.issue(`imp-${String(index)}`, grant);
  }

  expect(ctx.tickets.redeem(first.ticket)).toBeNull();
});

test('#issue evicts the oldest ticket of any caller past its live ticket limit', () => {
  const ctx = setupTest({ maxLiveTickets: 4 });
  const issued = Array.from({ length: 5 }, (_, index) => ctx.issue(`imp-${String(index)}`));
  const redeemed = issued.map((ticket) => ctx.tickets.redeem(ticket.ticket)?.impID ?? null);

  expect(redeemed.map(String)).toStrictEqual(['null', 'imp-1', 'imp-2', 'imp-3', 'imp-4']);
});

test('#redeem refuses a ticket whose caller has ended', () => {
  const ctx = setupTest();

  const credential = new AbortController();

  const issued = ctx.tickets.issue(toTagged<ImpID>('dev'), {
    principal: buildMockPrincipal(),
    ended: credential.signal,
  });

  credential.abort();

  expect(ctx.tickets.redeem(issued.ticket)).toBeNull();
});
