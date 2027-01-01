import { expect, onTestFinished, test } from 'bun:test';
import { createHeldMove } from '@impz/daemon/test-utils';
import { waitForMove } from './wait-for-move';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const held = await createHeldMove(stack, 'dev');

  return { client: held.source.client, advance: held.source.advance, ticket: held.ticket };
}

test('it asks again after a wait in which the move stayed in its phase, and returns the ticket once the move has ended', async () => {
  const ctx = await setupTest();

  const answers: boolean[] = [];
  const answeredOnce = Promise.withResolvers<undefined>();

  const client = {
    moves: {
      ...ctx.client.moves,
      status: async (...args: Parameters<typeof ctx.client.moves.status>) => {
        const asking = ctx.client.moves.status(...args);

        // ends the first wait, which sees no other phase
        if (answers.length === 0) {
          await ctx.client.moves.list();

          ctx.advance(25_000);
        }

        const answer = await asking;

        answers.push(answer.isOpen);
        answeredOnce.resolve(undefined);

        return answer;
      },
    },
  };

  const waiting = waitForMove(client, ctx.ticket);

  await answeredOnce.promise;

  await ctx.client.moves.abort({ ticket: ctx.ticket });

  const ended = await waiting;

  expect({ answers, ended }).toMatchObject({
    answers: [true, false],
    ended: { ticket: ctx.ticket, phase: 'aborted', isOpen: false, why: { code: 'ABORTED' } },
  });
});

test('it ends the wait on its signal, and leaves the move open', async () => {
  const ctx = await setupTest();

  const stopper = new AbortController();

  const waiting = waitForMove(ctx.client, ctx.ticket, { signal: stopper.signal });

  stopper.abort();

  await expect(waiting).rejects.toThrow();

  const open = await ctx.client.moves.list();

  expect(open).toMatchObject([{ ticket: ctx.ticket, isOpen: true }]);
});
