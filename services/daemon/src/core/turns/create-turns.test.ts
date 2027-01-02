import { expect, onTestFinished, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { buildMockImpRecord } from '../../test-utils/core/build-mock-imp-record';
import { buildRefused } from '../tables/refused';
import { createTurns } from './create-turns';

function setupTest() {
  const warnings: string[][] = [];

  const turns = createTurns((held, requested) => {
    warnings.push([held, requested]);
  });

  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  return { turns, warnings, gate };
}

test('#withImp releases the first ID when the wait for the second is cancelled', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const holder = ctx.turns.withImp('zinc', () => ctx.gate.promise);

  const removal = ctx.turns.withImp('zinc', () => Promise.resolve('removed'), {
    signal: controller.signal,
    together: ['zinc', 'ash'],
  });

  await waitFor(() => {
    expect(ctx.turns.countQueued('zinc')).toBe(2);
  });

  const whileQueued = ctx.turns.isTaken('ash');

  controller.abort(new Error('caller left'));

  await expect(removal).rejects.toThrow('caller left');

  const first = await ctx.turns.tryWithImp('ash', () => Promise.resolve('free'));
  const second = await ctx.turns.tryWithImp('zinc', () => Promise.resolve('busy'));

  ctx.gate.resolve();

  await holder;

  expect({ whileQueued, first, second, warnings: ctx.warnings }).toStrictEqual({
    whileQueued: true,
    first: { ran: true, value: 'free' },
    second: { ran: false },
    warnings: [],
  });
});

test('#withImp runs an ordered group as one turn and treats an inner wait as nested', async () => {
  const ctx = setupTest();
  const read = ctx.turns.observe('oak');

  const nested = ctx.turns.withImp(
    'zinc',
    () => ctx.turns.withImp('oak', () => Promise.resolve('done')),
    { together: ['ash', 'zinc'] },
  );

  await expect(nested).rejects.toThrow('nested wait for imp oak while holding zinc');

  expect(read.isFree()).toBeTrue();
  expect(ctx.warnings).toStrictEqual([['zinc', 'oak']]);

  read.end();
});

test('#withImp sees a live outer turn through an ended inner try', async () => {
  const ctx = setupTest();

  await ctx.turns.withImp('ash', async () => {
    const detached = Promise.withResolvers<void>();

    await ctx.turns.tryWithImp('zinc', () => {
      detached.resolve(
        (async () => {
          await ctx.gate.promise;

          await ctx.turns.withImp('oak', () => Promise.resolve());
        })(),
      );

      return Promise.resolve();
    });

    ctx.gate.resolve();

    await expect(detached.promise).rejects.toThrow('nested wait for imp oak while holding ash');
  });

  expect(ctx.warnings).toStrictEqual([['ash', 'oak']]);
});

test('#withImp ignores detached work after the originating turn ends', async () => {
  const ctx = setupTest();
  const detached = Promise.withResolvers<void>();

  await ctx.turns.withImp('ash', () => {
    detached.resolve(
      (async () => {
        await ctx.gate.promise;

        await ctx.turns.withImp('oak', () => Promise.resolve());
      })(),
    );

    return Promise.resolve();
  });

  ctx.gate.resolve();

  await detached.promise;

  expect(ctx.warnings).toStrictEqual([]);
});

test('#tryWithImp allows a nested try without reporting a wait', async () => {
  const ctx = setupTest();

  const result = await ctx.turns.tryWithImp('ash', () =>
    ctx.turns.tryWithImp('ash', () => Promise.resolve('busy')),
  );

  expect(result).toStrictEqual({ ran: true, value: { ran: false } });
  expect(ctx.warnings).toStrictEqual([]);
});

test('#tryWithImp refuses a wait during a successful try', async () => {
  const ctx = setupTest();

  const nested = ctx.turns.tryWithImp('ash', () =>
    ctx.turns.withImp('oak', () => Promise.resolve()),
  );

  await expect(nested).rejects.toThrow('nested wait for imp oak while holding ash');

  expect(ctx.warnings).toStrictEqual([['ash', 'oak']]);
});

test('#withImp refuses a same-imp wait before it can queue', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const nested = ctx.turns.withImp('ash', () => {
    try {
      return ctx.turns.withImp('ash', () => Promise.resolve(), { signal: controller.signal });
    } finally {
      controller.abort(new Error('cancelled'));
    }
  });

  await expect(nested).rejects.toThrow('nested wait for imp ash while holding ash');

  expect(ctx.turns.countQueued('ash')).toBe(0);
  expect(ctx.warnings).toStrictEqual([['ash', 'ash']]);
});

test('#waitForAll refuses to drain a queue that includes the caller', async () => {
  const ctx = setupTest();

  const nested = ctx.turns.withImp('ash', () => {
    expect(() => ctx.turns.waitForAll()).toThrow('while holding ash');

    return Promise.resolve();
  });

  await nested;

  await ctx.turns.waitForAll();
});

test('#observe rejects a read overlapped by a completed turn, even when the imp is free again', async () => {
  const ctx = setupTest();
  const first = ctx.turns.observe('jar');
  const sibling = ctx.turns.observe('clay');

  await ctx.turns.withImp('lid', () => Promise.resolve(), { together: ['jar'] });

  const next = ctx.turns.observe('jar');
  const uninterrupted = first.isFree();

  first.end();

  expect(uninterrupted).toBeFalse();
  expect(next.isFree()).toBeTrue();
  expect(sibling.isFree()).toBeTrue();

  next.end();
  sibling.end();
});

test('#observe notices a try-turn that ended before the row arrived', async () => {
  const ctx = setupTest();
  const read = ctx.turns.observe('ash');

  await ctx.turns.tryWithImp('ash', () => Promise.resolve());

  expect(read.isFree()).toBeFalse();

  read.end();
});

test('#withRecord refuses a row without a turn', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord();

  await expect(ctx.turns.withRecord(imp, () => Promise.resolve())).rejects.toThrow(
    /own active turn/u,
  );
});

test('#withRecord refuses a row during another imp’s turn', async () => {
  const ctx = setupTest();
  const imp = buildMockImpRecord({ id: 'oak' });

  const refused = ctx.turns.withImp('pine', () =>
    ctx.turns.withRecord(imp, () => Promise.resolve()),
  );

  await expect(refused).rejects.toThrow(/own active turn/u);
});

test('#withImp refuses to wait for a second imp while it holds one', async () => {
  const ctx = setupTest();

  const nested = ctx.turns.withImp('new', () =>
    ctx.turns.withImp('existing', () => Promise.resolve()),
  );

  await expect(nested).rejects.toThrow('nested wait for imp existing while holding new');

  expect(ctx.warnings).toStrictEqual([['new', 'existing']]);
});

test('#withImp refuses ordinary work after admission closes', async () => {
  const ctx = setupTest();
  const closing = buildRefused('SERVICE_UNAVAILABLE', 'closing');

  ctx.turns.stopAdmission(closing);

  const answer = await ctx.turns.withImp('orchard', () => Promise.resolve('late'));

  expect(answer).toStrictEqual(closing);
});

test('#withImp refuses work that still waits for its turn when admission closes', async () => {
  const ctx = setupTest();
  const taken = Promise.withResolvers<void>();

  const first = ctx.turns.withImp('orchard', () => {
    taken.resolve();

    return ctx.gate.promise;
  });

  const waiting = ctx.turns.withImp('orchard', () => Promise.resolve('late'));

  await taken.promise;

  const closing = buildRefused('SERVICE_UNAVAILABLE', 'closing');

  ctx.turns.stopAdmission(closing);
  ctx.gate.resolve();

  await first;

  const waited = await waiting;

  expect(waited).toStrictEqual(closing);
});

test('#tryWithImp skips work after admission closes', async () => {
  const ctx = setupTest();

  ctx.turns.stopAdmission(buildRefused('SERVICE_UNAVAILABLE', 'closing'));

  const result = await ctx.turns.tryWithImp('orchard', () => Promise.resolve('late'));

  expect(result).toStrictEqual({ ran: false });
});

test('#observe invalidates an observation when admission closes', () => {
  const ctx = setupTest();
  const read = ctx.turns.observe('orchard');

  onTestFinished(read.end);

  ctx.turns.stopAdmission(buildRefused('SERVICE_UNAVAILABLE', 'closing'));

  expect(read.isFree()).toBeFalse();
});

test('#observe finds no imp free after admission closes', () => {
  const ctx = setupTest();

  ctx.turns.stopAdmission(buildRefused('SERVICE_UNAVAILABLE', 'closing'));

  const read = ctx.turns.observe('orchard');

  onTestFinished(read.end);

  expect(read.isFree()).toBeFalse();
});

test('#withImp lets shutdown take a fresh turn after admission closes', async () => {
  const ctx = setupTest();

  ctx.turns.stopAdmission(buildRefused('SERVICE_UNAVAILABLE', 'closing'));

  const result = await ctx.turns.withImp('orchard', () => Promise.resolve('slept'), {
    isShutdown: true,
  });

  expect(result).toBe('slept');
});

test('#withImp refuses a nested shutdown turn after admission closes', async () => {
  const ctx = setupTest();

  ctx.turns.stopAdmission(buildRefused('SERVICE_UNAVAILABLE', 'closing'));

  const nested = ctx.turns.withImp(
    'orchard',
    () => ctx.turns.withImp('shed', () => Promise.resolve(), { isShutdown: true }),
    { isShutdown: true },
  );

  await expect(nested).rejects.toThrow('nested wait for imp shed while holding orchard');
});
