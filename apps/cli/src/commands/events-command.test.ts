import { expect, mock, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import { procedureOwners } from '@impz/api';
import { CLIENT_VERSION, createImpClient } from '@impz/client';
import type { ImpEvent } from '@impz/client';
import { buildStubImpdError } from '@impz/client/test-utils/build-stub-impd-error';
import {
  buildImagePaths,
  buildMockNewImage,
  buildStubImpdReleaseFetch,
  createImage,
} from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import type { SnapshotLine } from '../output/build-snapshot-lines';
import { buildStubBackoffClock } from '../test-utils/build-stub-backoff-clock';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startStubSilentHost } from '../test-utils/start-stub-silent-host';
import { printEvents } from './events-command';

const hasEvents = Object.hasOwn(procedureOwners, 'events.stream');

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  const impd = harness.impd;
  const port = harness.config.apiPort;

  // Bun stops a server that a test stopped already again as a no-op
  const startListener = (): void => {
    impd.api.app.listen({ port, hostname: '127.0.0.1' });

    const server = impd.api.app.server;

    invariant(server, 'impd listens once listen returns');

    stack.defer(() => server.stop(true));
  };

  const sendRequest = (request: Request) => impd.api.app.handle(request);

  return {
    stack,
    sendRequest,
    rootToken,
    client: createImpClient({ url: 'http://impd.test', token: rootToken, fetch: sendRequest }),
    db: harness.db,
    dataDir: harness.dataDir,
    createTestImage: harness.createTestImage,
    url: harness.url,
    stopListener: () => impd.api.app.stop(true),
    startListener,
  };
}

test('it prints only the named imp’s events, and reconnects after impd’s connection drops', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });
  await createReadyImp(ctx.client, { name: 'web', image: 'base' });

  const live = createImpClient({ url: ctx.url, token: ctx.rootToken });
  const warn = mock<(line: string) => void>();

  const backoff = buildStubBackoffClock({
    at: 1,
    onWait: () => {
      ctx.startListener();
    },
  });

  const print = mock<(event: ImpEvent | SnapshotLine) => void>();

  const printing = printEvents(
    {
      events: {
        snapshot: () => live.events.snapshot(),
        stream: async (cursor) => {
          const stream = await live.events.stream(cursor);

          ignoreRejection(
            ctx.stopListener(),
            'the test awaits the end of the listener that this stops',
          );

          return stream;
        },
      },
      checkServer: () => live.checkServer(),
      now: Date.now,
      wait: backoff.wait,
      warn,
    },
    'dev',
    print,
  );

  // an older Bun leaves the error's code out of a fetch error's message
  await expect(printing).rejects.toThrowWithMessage(
    Error,
    /^the event stream ended 5 times in a row: (?:ECONNREFUSED: )?Unable to connect\. Is the computer able to access the url\?$/v,
  );

  expect(print.mock.calls.map(([event]) => event)).toStrictEqual([
    expect.objectContaining({
      ev: 'ImpAdded',
      reason: 'snapshot',
      imp: expect.objectContaining({ name: 'dev' }),
    }),
    expect.objectContaining({
      ev: 'ImpAdded',
      reason: 'snapshot',
      imp: expect.objectContaining({ name: 'dev' }),
    }),
  ]);

  expect(backoff.delays).toStrictEqual([1000, 2000, 4000, 8000]);

  expect(warn.mock.calls).toStrictEqual([
    [
      expect.stringMatching(
        /^impz: the event stream ended \((?:ECONNRESET: )?The socket connection was closed unexpectedly\. For more information, pass `verbose: true` in the second argument to fetch\(\)\); reconnecting in 1000ms$/v,
      ),
    ],
    [
      expect.stringMatching(
        /^impz: the event stream ended \((?:ECONNRESET: )?The socket connection was closed unexpectedly\. For more information, pass `verbose: true` in the second argument to fetch\(\)\); reconnecting in 2000ms$/v,
      ),
    ],
    [
      expect.stringMatching(
        /^impz: the event stream ended \((?:ECONNREFUSED: )?Unable to connect\. Is the computer able to access the url\?\); reconnecting in 4000ms$/v,
      ),
    ],
    [
      expect.stringMatching(
        /^impz: the event stream ended \((?:ECONNREFUSED: )?Unable to connect\. Is the computer able to access the url\?\); reconnecting in 8000ms$/v,
      ),
    ],
  ]);
});

test('it prints every imp’s events when no imp is named', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });
  await createReadyImp(ctx.client, { name: 'web', image: 'base' });

  const live = createImpClient({ url: ctx.url, token: ctx.rootToken });
  const events: (ImpEvent | SnapshotLine)[] = [];

  const printing = printEvents(
    {
      events: live.events,
      checkServer: () => live.checkServer(),
      now: Date.now,
      wait: () => Promise.resolve(),
      warn: () => {},
    },
    null,
    (event) => {
      events.push(event);

      if (events.length === 2) {
        ignoreRejection(
          ctx.stopListener(),
          'the test awaits the end of the listener that this stops',
        );
      }
    },
  );

  await expect(printing).rejects.toThrow();

  expect(events).toStrictEqual([
    expect.objectContaining({
      ev: 'ImpAdded',
      imp: expect.objectContaining({ name: 'dev' }),
    }),
    expect.objectContaining({
      ev: 'ImpAdded',
      imp: expect.objectContaining({ name: 'web' }),
    }),
  ]);
});

test('it prints each event as one line of JSON', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const liveOutput = { stdout: '', stderr: '' };

  const running = runCLIInProcess({
    args: ['events', 'dev'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    clock: createFakeClock(),
    liveOutput,
  });

  ignoreRejection(
    running,
    'the test reads the output of a command that follows impd until it ends',
  );

  await waitFor(() => {
    expect(liveOutput.stdout).toEndWith('\n');
  });

  expect(JSON.parse(liveOutput.stdout)).toMatchObject({
    ev: 'ImpAdded',
    reason: 'snapshot',
    imp: { name: 'dev', state: 'running' },
  });
});

test('it prints each event as one line of text for --human', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev', image: 'base' });

  const liveOutput = { stdout: '', stderr: '' };

  const running = runCLIInProcess({
    args: ['events', 'dev', '--human'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    clock: createFakeClock(),
    liveOutput,
  });

  ignoreRejection(
    running,
    'the test reads the output of a command that follows impd until it ends',
  );

  await waitFor(() => {
    expect(liveOutput.stdout).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z ImpAdded dev running\n$/u);
  });
});

test('it starts the count and the backoff again after a stream that lasted', async () => {
  const ctx = await setupTest();

  await ctx.stopListener();

  const live = createImpClient({ url: ctx.url, token: ctx.rootToken });

  const backoff = buildStubBackoffClock({
    at: 2,
    onWait: () => {
      ctx.startListener();
    },
  });

  const printing = printEvents(
    {
      events: {
        snapshot: () => live.events.snapshot(),
        stream: async (cursor) => {
          const stream = await live.events.stream(cursor);

          backoff.advance(20_000);

          ignoreRejection(
            ctx.stopListener(),
            'the test awaits the end of the listener that this stops',
          );

          return stream;
        },
      },
      checkServer: () => live.checkServer(),
      now: backoff.now,
      wait: backoff.wait,
      warn: () => {},
    },
    null,
    () => {},
  );

  // an older Bun leaves the error's code out of a fetch error's message
  await expect(printing).rejects.toThrowWithMessage(
    Error,
    /^the event stream ended 5 times in a row: (?:ECONNREFUSED: )?Unable to connect\. Is the computer able to access the url\?$/v,
  );

  expect(backoff.delays).toStrictEqual([1000, 2000, 1000, 2000, 4000, 8000]);
});

test('it reconnects after impd fails the stream with a server error', async () => {
  const ctx = await setupTest();

  await ctx.db.destroy();

  const warn = mock<(line: string) => void>();

  const printing = printEvents(
    {
      events: ctx.client.events,
      checkServer: () => ctx.client.checkServer(),
      now: Date.now,
      wait: () => Promise.resolve(),
      warn,
    },
    null,
    () => {},
  );

  await expect(printing).rejects.toThrowWithMessage(
    Error,
    'the event stream ended 5 times in a row: Internal server error',
  );

  expect(warn.mock.calls[0]).toStrictEqual([
    'impz: the event stream ended (Internal server error); reconnecting in 1000ms',
  ]);
});

test('it rethrows impd’s refusal of a token it does not know, without retrying', async () => {
  const ctx = await setupTest();

  const stranger = createImpClient({
    url: 'http://impd.test',
    token: 'not-a-token',
    fetch: ctx.sendRequest,
  });

  const wait = mock<(durationMs: number) => Promise<void>>(() => Promise.resolve());

  const printing = printEvents(
    {
      events: stranger.events,
      checkServer: () => stranger.checkServer(),
      now: Date.now,
      wait,
      warn: () => {},
    },
    null,
    () => {},
  );

  await expect(printing).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    cause: { response: { status: 401 } },
  });

  expect(wait).not.toHaveBeenCalled();
});

test('it says to upgrade an impd that has no snapshot procedure, without retrying', async () => {
  const ctx = await setupTest();

  // impd answers the procedure an older release lacked with its own
  // plain-text not-found
  const older = createImpClient({
    url: 'http://impd.test',
    token: ctx.rootToken,
    fetch: buildStubImpdReleaseFetch(ctx.sendRequest, { withoutProcedures: ['events/snapshot'] })
      .fetch,
  });

  const info = await ctx.client.system.info();

  const wait = mock<(durationMs: number) => Promise<void>>(() => Promise.resolve());
  const warn = mock<(line: string) => void>();

  const printing = printEvents(
    {
      events: older.events,
      checkServer: () => older.checkServer(),
      now: Date.now,
      wait,
      warn,
    },
    null,
    () => {},
  );

  await expect(printing).rejects.toThrowWithMessage(
    Error,
    `impd ${info.version} has no event stream; upgrade it to ${CLIENT_VERSION}`,
  );

  expect(wait).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

// no impd sends this; its input is the NOT_FOUND an oRPC router sends for a
// procedure it does not have
test('it says to upgrade an impd that answers NOT_FOUND for the snapshot', async () => {
  const printing = printEvents(
    {
      events: {
        snapshot: () => Promise.reject(buildStubImpdError('NOT_FOUND')),
        stream: () => Promise.reject(buildStubImpdError('NOT_FOUND')),
      },
      checkServer: () =>
        Promise.resolve({ clientVersion: '0.3.0', serverVersion: '0.2.2', compatible: false }),
      now: Date.now,
      wait: () => Promise.resolve(),
      warn: () => {},
    },
    null,
    () => {},
  );

  await expect(printing).rejects.toThrowWithMessage(
    Error,
    'impd 0.2.2 has no event stream; upgrade it to 0.3.0',
  );
});

test.skipIf(hasEvents)(
  'it reports that the local build lacks events before contacting impd',
  async () => {
    const ctx = await setupTest();

    const host = startStubSilentHost(ctx.stack);

    const result = await runCLIInProcess({
      args: ['events'],
      env: { IMP_URL: host.url, IMP_TOKEN: 'fixture' },
    });

    expect({ ...result, requests: host.requests }).toStrictEqual({
      stdout: '',
      stderr:
        '{"error":{"kind":"refused","code":"MISSING_FEATURE","message":"This impz build does not support events."}}\n',
      code: 1,
      requests: [],
    });
  },
);
