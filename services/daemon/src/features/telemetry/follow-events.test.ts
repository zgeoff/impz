import { Database } from 'bun:sqlite';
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
        flushSpans: () => Promise.resolve(),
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

  ctx.log.push(...Array.from({ length: 201 }, (_, index) => `event-${String(index)}`));
  ctx.follow('0');

  await waitFor(() => {
    expect(ctx.stored).toStrictEqual(['200', '201']);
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

test('it reads no further page until a position that failed to store is stored', async () => {
  const ctx = setupTest();

  const db = new Database(':memory:');

  onTestFinished(() => {
    db.close();
  });

  db.run('CREATE TABLE positions (position TEXT NOT NULL)');
  db.run('PRAGMA query_only = 1');
  ctx.log.push('created');

  ctx.follow('0', {
    writePosition: (position) =>
      Promise.try(() => {
        db.run('INSERT INTO positions VALUES (?)', [position]);
      }),
  });

  await waitFor(() => {
    expect(ctx.failures).toHaveLength(1);
  });

  ctx.add('booted');

  await waitFor(() => {
    expect(ctx.failures).toHaveLength(2);
  });

  expect(ctx.counted).toStrictEqual(['created']);
});

test('it counts no event twice after its position failed to store', async () => {
  const ctx = setupTest();

  const db = new Database(':memory:');

  onTestFinished(() => {
    db.close();
  });

  db.run('CREATE TABLE positions (position TEXT NOT NULL)');
  db.run('PRAGMA query_only = 1');
  ctx.log.push('created');

  ctx.follow('0', {
    writePosition: (position) =>
      Promise.try(() => {
        db.run('INSERT INTO positions VALUES (?)', [position]);
      }),
  });

  await waitFor(() => {
    expect(ctx.failures).toHaveLength(1);
  });

  db.run('PRAGMA query_only = 0');
  ctx.add('booted');

  await waitFor(() => {
    expect({
      counted: ctx.counted,
      stored: db.query('SELECT position FROM positions').values(),
    }).toStrictEqual({ counted: ['created', 'booted'], stored: [['1'], ['2']] });
  });
});

test('it sends the spans of a full page before it reads the next one', async () => {
  const ctx = setupTest();
  const sending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  ctx.log.push(...Array.from({ length: 201 }, (_, index) => `event-${String(index)}`));

  ctx.follow('0', {
    flushSpans: () => {
      sending.resolve();

      return release.promise;
    },
  });

  await sending.promise;

  const whileSending = ctx.counted.length;

  release.resolve();

  await waitFor(() => {
    expect({ whileSending, counted: ctx.counted.length }).toStrictEqual({
      whileSending: 200,
      counted: 201,
    });
  });
});

test('it sends the spans of events that came a few at a time before too many wait', async () => {
  const ctx = setupTest();
  const countedAtSend: number[] = [];

  ctx.log.push(...Array.from({ length: 150 }, (_, index) => `event-${String(index)}`));

  ctx.follow('0', {
    flushSpans: () => {
      countedAtSend.push(ctx.counted.length);

      return Promise.resolve();
    },
  });

  await waitFor(() => {
    expect(ctx.stored).toStrictEqual(['150']);
  });

  ctx.log.push(...Array.from({ length: 149 }, (_, index) => `later-${String(index)}`));
  ctx.add('last');

  await waitFor(() => {
    expect({ countedAtSend, counted: ctx.counted.length }).toStrictEqual({
      countedAtSend: [200],
      counted: 300,
    });
  });
});

test('it goes on, and reports the failure, when the spans of a page can’t be sent', async () => {
  const ctx = setupTest();

  ctx.log.push(...Array.from({ length: 201 }, (_, index) => `event-${String(index)}`));

  ctx.follow('0', {
    flushSpans: async () => {
      await fetch('http://127.0.0.1:1/v1/traces');
    },
  });

  await waitFor(() => {
    expect({ stored: ctx.stored, failures: ctx.failures }).toStrictEqual({
      stored: ['200', '201'],
      failures: [expect.any(Error)],
    });
  });
});

test('it closes while the spans of a page are still being sent', async () => {
  const ctx = setupTest();
  const sending = Promise.withResolvers<void>();

  ctx.log.push(...Array.from({ length: 201 }, (_, index) => `event-${String(index)}`));

  const close = ctx.follow('0', {
    flushSpans: () => {
      sending.resolve();

      return Promise.withResolvers<void>().promise;
    },
  });

  await sending.promise;
  await close();

  expect(ctx.stored).toStrictEqual(['200']);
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
