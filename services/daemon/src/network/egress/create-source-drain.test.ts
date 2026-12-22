import { expect, test } from 'bun:test';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createSourceDrain } from './create-source-drain';

function setupTest() {
  const datagrams: string[] = [];
  const connections: string[] = [];
  const closed: string[] = [];
  const finished: string[] = [];
  const expiries: (() => void)[] = [];
  const unsent = { datagram: false };

  const drain = createSourceDrain(
    {
      sendDatagram: (text) => {
        datagrams.push(text);

        return !unsent.datagram;
      },
      sendConnection: (text) => {
        connections.push(text);

        return Promise.resolve(() => {
          closed.push(text);
        });
      },
    },
    {
      startTimer: (fire) => {
        expiries.push(fire);

        return () => {};
      },
      timeoutMs: 5000,
    },
  );

  // runs the drain and notes when it returns
  const startDrain = async (address: string): Promise<void> => {
    await drain.drain(address);

    finished.push(address);
  };

  const readDatagram = () => new TextEncoder().encode(datagrams[0] ?? '');
  const readConnection = () => new TextEncoder().encode(connections[0] ?? '');

  return {
    drain,
    expiries,
    unsent,
    datagrams,
    connections,
    closed,
    finished,
    startDrain,
    readDatagram,
    readConnection,
  };
}

test('#drain refuses the address until both markers are read, and no longer after', async () => {
  const ctx = setupTest();
  const draining = ctx.startDrain('10.66.0.2');

  await waitFor(() => {
    expect(ctx.connections).toHaveLength(1);
  });

  const during = ctx.drain.isRetiring('10.66.0.2');
  const other = ctx.drain.isRetiring('10.66.0.6');

  ctx.drain.settleMarker(ctx.readDatagram());
  ctx.drain.settleMarker(ctx.readConnection());

  await draining;

  expect([during, other, ctx.drain.isRetiring('10.66.0.2')]).toStrictEqual([true, false, false]);
});

test('#drain stays pending while only the datagram is read', async () => {
  const ctx = setupTest();
  const draining = ctx.startDrain('10.66.0.2');

  await waitFor(() => {
    expect(ctx.connections).toHaveLength(1);
  });

  ctx.drain.settleMarker(ctx.readDatagram());

  // a turn of the event loop, in which every promise that can settle has settled
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  const pending = [...ctx.finished];

  ctx.drain.settleMarker(ctx.readConnection());

  await draining;

  expect([pending, ctx.finished]).toStrictEqual([[], ['10.66.0.2']]);
});

test('#drain closes the marker connection once it returns', async () => {
  const ctx = setupTest();
  const draining = ctx.startDrain('10.66.0.2');

  await waitFor(() => {
    expect(ctx.connections).toHaveLength(1);
  });

  ctx.drain.settleMarker(ctx.readDatagram());
  ctx.drain.settleMarker(ctx.readConnection());

  await draining;

  expect(ctx.closed).toStrictEqual(ctx.connections);
});

test('#drain cuts the sockets of the address and leaves the others', () => {
  const ctx = setupTest();
  const cut: string[] = [];

  ctx.drain.trackSocket({
    remoteAddress: '10.66.0.2',
    terminate: () => {
      cut.push('10.66.0.2');
    },
  });

  ctx.drain.trackSocket({
    remoteAddress: '10.66.0.6',
    terminate: () => {
      cut.push('10.66.0.6');
    },
  });

  ignoreRejection(ctx.drain.drain('10.66.0.2'), 'the drain has no query to wait for');

  expect(cut).toStrictEqual(['10.66.0.2']);
});

test('#drain waits for the work of a query that the address sent before', async () => {
  const ctx = setupTest();
  const work = Promise.withResolvers<void>();

  ctx.drain.trackWork('10.66.0.2', work.promise);

  const draining = ctx.startDrain('10.66.0.2');

  await waitFor(() => {
    expect(ctx.connections).toHaveLength(1);
  });

  ctx.drain.settleMarker(ctx.readDatagram());
  ctx.drain.settleMarker(ctx.readConnection());

  // a turn of the event loop, in which every promise that can settle has settled
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  const pending = [...ctx.finished];

  work.resolve();

  await draining;

  expect([pending, ctx.finished]).toStrictEqual([[], ['10.66.0.2']]);
});

test('#settleMarker ignores bytes that look like a marker but name no drain', () => {
  const ctx = setupTest();
  const isMarker = ctx.drain.settleMarker(new TextEncoder().encode('imp-drain:datagram:forged'));

  expect(isMarker).toBeFalse();
});

test('#settleMarker ignores an ordinary query', () => {
  const ctx = setupTest();

  expect(ctx.drain.settleMarker(new Uint8Array([0, 1, 2, 3]))).toBeFalse();
});

test('#drain fails when its datagram is not sent, and keeps the address refused', async () => {
  const ctx = setupTest();

  ctx.unsent.datagram = true;

  const draining = ctx.drain.drain('10.66.0.2');

  await expect(draining).rejects.toThrow(/could not send/v);

  expect(ctx.drain.isRetiring('10.66.0.2')).toBeTrue();
});

test('#drain fails once its limit passes, and a later drain of the address starts anew and returns', async () => {
  const ctx = setupTest();
  const first = ctx.drain.drain('10.66.0.2');

  await waitFor(() => {
    expect(ctx.connections).toHaveLength(1);
  });

  ctx.expiries[0]?.();

  await expect(first).rejects.toThrow(/over its limit/v);

  const refusedAfterTimeout = ctx.drain.isRetiring('10.66.0.2');
  const second = ctx.drain.drain('10.66.0.2');

  await waitFor(() => {
    expect(ctx.connections).toHaveLength(2);
  });

  // the markers of the first drain settle nothing now
  ctx.drain.settleMarker(new TextEncoder().encode(ctx.datagrams[0] ?? ''));
  ctx.drain.settleMarker(new TextEncoder().encode(ctx.datagrams[1] ?? ''));
  ctx.drain.settleMarker(new TextEncoder().encode(ctx.connections[1] ?? ''));

  await second;

  expect([refusedAfterTimeout, ctx.drain.isRetiring('10.66.0.2')]).toStrictEqual([true, false]);
});

test('#settleStream settles a connection marker that arrives in two chunks', async () => {
  const ctx = setupTest();
  const connection = {};
  const draining = ctx.startDrain('10.66.0.2');

  await waitFor(() => {
    expect(ctx.connections).toHaveLength(1);
  });

  ctx.drain.settleMarker(ctx.readDatagram());

  const marker = ctx.connections[0] ?? '';
  const first = ctx.drain.settleStream(connection, new TextEncoder().encode(marker.slice(0, 20)));
  const second = ctx.drain.settleStream(connection, new TextEncoder().encode(marker.slice(20)));

  await draining;

  expect([first, second]).toStrictEqual([false, true]);
});

test('#settleStream ignores the bytes of a connection that are no marker', () => {
  const ctx = setupTest();

  expect(ctx.drain.settleStream({}, new Uint8Array([0, 1, 2, 3]))).toBeFalse();
});
