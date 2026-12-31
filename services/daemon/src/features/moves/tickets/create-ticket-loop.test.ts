import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createTicketLoop } from './create-ticket-loop';
import type { StepResult } from './types';

type Step = StepResult | Error;

// runs the steps given for each ticket, in order, and then rests
function setupTest(plan: Readonly<Record<string, readonly Step[]>>) {
  const stopping = new AbortController();

  const steps: string[] = [];
  const waits: number[] = [];
  const warnings: unknown[] = [];
  const running: Promise<void>[] = [];

  const left = new Map(Object.entries(plan).map(([ticket, results]) => [ticket, [...results]]));

  // set by a test to hold each wait until something ends it
  const hold = { isOn: false };

  const loop = createTicketLoop({
    listOpen: () => Promise.resolve([...left.keys()]),
    runStep: (ticket) => {
      steps.push(ticket);

      const result = left.get(ticket)?.shift() ?? 'rest';

      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    runSoon: (_label, work) => {
      running.push(work());
    },
    wait: (durationMs, signal) => {
      waits.push(durationMs);

      return hold.isOn
        ? new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(new Error('the wait ended'));
            });
          })
        : Promise.resolve();
    },
    stopping: stopping.signal,
    log: {
      info: () => {},
      warn: (_message, fields) => {
        warnings.push(fields);
      },
      error: () => {},
    },
  });

  return { loop, steps, waits, warnings, stopping, hold, finish: () => Promise.all(running) };
}

test('it goes on with a ticket until a step leaves nothing to do', async () => {
  const ctx = setupTest({ amber: ['again', 'again', 'rest'] });

  ctx.loop.trigger('amber');

  await ctx.finish();

  expect(ctx.steps).toStrictEqual(['amber', 'amber', 'amber']);
});

test('it waits twice as long after each failure in a row, up to a minute', async () => {
  const failure = new Error('no answer');

  const ctx = setupTest({ amber: Array.from({ length: 8 }, () => failure) });

  ctx.loop.trigger('amber');

  await ctx.finish();

  expect(ctx.waits).toStrictEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
});

test('it starts its waits again from a second once a step passes', async () => {
  const failure = new Error('no answer');

  const ctx = setupTest({ amber: [failure, failure, 'again', failure] });

  ctx.loop.trigger('amber');

  await ctx.finish();

  expect(ctx.waits).toStrictEqual([1000, 2000, 1000]);
});

test('it tries at once when somebody asks during a wait', async () => {
  const ctx = setupTest({ amber: [new Error('no answer')] });

  ctx.hold.isOn = true;

  ctx.loop.trigger('amber');

  await waitFor(() => {
    expect(ctx.waits).toHaveLength(1);
  });

  ctx.loop.trigger('amber');

  await ctx.finish();

  expect(ctx.steps).toStrictEqual(['amber', 'amber']);
});

test('it runs a ticket again when somebody asked while its last step ran', async () => {
  const ctx = setupTest({ amber: ['rest'] });

  ctx.loop.trigger('amber');
  ctx.loop.trigger('amber');

  await ctx.finish();

  expect(ctx.steps).toStrictEqual(['amber', 'amber']);
});

test('it goes on with each open ticket, and never on one twice at once', async () => {
  const ctx = setupTest({ amber: ['rest'], cobalt: ['rest'] });

  await Promise.all([ctx.loop.run(), ctx.loop.run()]);
  await ctx.finish();

  expect(ctx.steps.toSorted()).toStrictEqual(['amber', 'cobalt']);
});

test('it ends the wait and starts no step once impd stops', async () => {
  const ctx = setupTest({ amber: [new Error('no answer'), 'again'] });

  ctx.hold.isOn = true;

  ctx.loop.trigger('amber');

  await waitFor(() => {
    expect(ctx.waits).toHaveLength(1);
  });

  ctx.stopping.abort();

  await ctx.finish();

  expect(ctx.steps).toStrictEqual(['amber']);
});
