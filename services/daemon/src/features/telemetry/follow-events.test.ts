import { expect, onTestFinished, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import type { EventPosition } from '../../core/events/events';
import { buildRefused } from '../../core/tables/refused';
import { followEvents } from './follow-events';
import type { ExportedLog } from './types';

function setupTest() {
  const log: string[] = [];
  const stored: string[] = [];
  const counted: string[] = [];
  const failures: unknown[] = [];

  const listeners = new Set<() => void>();

  const events: ExportedLog = {
    read: (after, limit) => {
      const from = after === null ? log.length : Number(after);

      if (from > log.length) {
        return Promise.resolve(buildRefused('POSITION_LOST', 'This event position is gone.'));
      }

      const page = log.slice(from, from + limit);

      return Promise.resolve({
        events: page.map((kind) => ({ kind, atMs: 0, imp: null, body: {} })),
        next: toTagged<EventPosition>(String(from + page.length)),
      });
    },
    follow: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    log,
    stored,
    counted,
    failures,
    add: (kind: string) => {
      log.push(kind);

      for (const listener of listeners) {
        listener();
      }
    },
    follow: (from: string, changes: Partial<Parameters<typeof followEvents>[0]> = {}) => {
      const close = followEvents({
        events,
        from: toTagged<EventPosition>(from),
        writePosition: (position) => {
          stored.push(position);

          return Promise.resolve();
        },
        record: (event) => {
          counted.push(event.kind);
        },
        logFailure: (error) => {
          failures.push(error);
        },
        ...changes,
      });

      onTestFinished(close);

      return close;
    },
  };
}

test('it records what came after the position, and then each event that the log gains', async () => {
  const ctx = setupTest();

  ctx.log.push('created', 'booted', 'slept');
  ctx.follow('1');

  await waitFor(() => {
    expect(ctx.stored).toStrictEqual(['3']);
  });

  ctx.add('woke');

  await waitFor(() => {
    expect({ counted: ctx.counted, stored: ctx.stored }).toStrictEqual({
      counted: ['booted', 'slept', 'woke'],
      stored: ['3', '4'],
    });
  });
});

test('it reads a log of more than one page to its end', async () => {
  const ctx = setupTest();

  ctx.log.push(...Array.from({ length: 501 }, (_, index) => `event-${String(index)}`));
  ctx.follow('0');

  await waitFor(() => {
    expect(ctx.stored).toStrictEqual(['500', '501']);
  });

  expect(ctx.counted).toStrictEqual(ctx.log);
});

test('it goes to the end of a log that no longer has its position', async () => {
  const ctx = setupTest();

  ctx.log.push('created', 'booted');
  ctx.follow('60');

  await waitFor(() => {
    expect(ctx.stored).toStrictEqual(['2']);
  });

  ctx.add('slept');

  await waitFor(() => {
    expect(ctx.counted).toStrictEqual(['slept']);
  });
});

test('it counts no event twice after its position failed to store', async () => {
  const ctx = setupTest();

  ctx.log.push('created');

  const busy = new Error('SQLITE_BUSY');

  const answers: (() => Promise<void>)[] = [() => Promise.reject(busy)];

  ctx.follow('0', {
    writePosition: async (position) => {
      await answers.shift()?.();

      ctx.stored.push(position);
    },
  });

  await waitFor(() => {
    expect(ctx.failures).toStrictEqual([busy]);
  });

  ctx.add('booted');

  await waitFor(() => {
    expect({ counted: ctx.counted, stored: ctx.stored }).toStrictEqual({
      counted: ['created', 'booted'],
      stored: ['2'],
    });
  });
});

test('it stores the page in hand before it closes, and records nothing after that', async () => {
  const ctx = setupTest();
  const storing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  ctx.log.push('created');

  const close = ctx.follow('0', {
    writePosition: async (position) => {
      storing.resolve();

      await release.promise;

      ctx.stored.push(position);
    },
  });

  await storing.promise;

  const closed = close();

  ctx.add('booted');
  release.resolve();

  await closed;

  expect({ counted: ctx.counted, stored: ctx.stored }).toStrictEqual({
    counted: ['created'],
    stored: ['1'],
  });
});
