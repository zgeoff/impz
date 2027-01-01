import { expect, onTestFinished, test } from 'bun:test';
import { createHeldMove } from '@impz/daemon/test-utils';
import { waitFor } from '@zgeoff/testing';
import { waitForMove } from './wait-for-move';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const held = await createHeldMove(stack, 'dev');

  return { client: held.source.client, advance: held.source.advance, ticket: held.ticket };
}

test('it asks again after a wait in which the move stayed in its phase, and returns the ticket once the move has ended', async () => {
  const ctx = await setupTest();

  const phases: string[] = [];

  const client = {
    moves: {
      ...ctx.client.moves,
      status: async (...args: Parameters<typeof ctx.client.moves.status>) => {
        const answer = await ctx.client.moves.status(...args);

        phases.push(answer.phase);

        return answer;
      },
    },
  };

  const waiting = waitForMove(client, ctx.ticket);

  // ends the first wait, which sees no other phase
  await waitFor(() => {
    ctx.advance(25_000);

    expect(phases).not.toBeEmpty();
  });

  await ctx.client.moves.abort({ ticket: ctx.ticket });

  const ended = await waiting;

  expect({ first: phases[0], last: phases.at(-1), ended }).toStrictEqual({
    first: 'offered',
    last: 'aborted',
    ended: {
      ticket: ctx.ticket,
      side: 'source',
      peer: 'target',
      imp: { id: expect.any(String), name: 'dev', project: null },
      phase: 'aborted',
      isOpen: false,
      why: { code: 'ABORTED', message: 'somebody gave the move up' },
      left: [],
      changedAtMs: expect.any(Number),
    },
  });
});

test('it ends the wait on its signal, and leaves the move open', async () => {
  const ctx = await setupTest();

  const stopper = new AbortController();

  const waiting = waitForMove(ctx.client, ctx.ticket, { signal: stopper.signal });

  stopper.abort();

  await expect(waiting).rejects.toThrow();

  const open = await ctx.client.moves.list();

  expect(open.map((move) => [move.ticket, move.isOpen])).toStrictEqual([[ctx.ticket, true]]);
});
