import { expect, onTestFinished, test } from 'bun:test';
import { claimFreePorts } from '@zgeoff/testing/process';
import { startRealTimer } from '../../platform/process/start-real-timer';
import { waitForPort } from './wait-for-port';

test('it returns true once a server listens on the port', async () => {
  const port = claimFreePorts(1).take();

  const waited = waitForPort({
    host: '127.0.0.1',
    port,
    timeoutMs: 4000,
    startTimer: startRealTimer,
    signal: new AbortController().signal,
  });

  const server = Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response('ok') });

  onTestFinished(() => server.stop(true));

  const isListening = await waited;

  expect(isListening).toBeTrue();
});

test('it returns false when nothing listens in time', async () => {
  const waited = waitForPort({
    host: '127.0.0.1',
    port: claimFreePorts(1).take(),
    timeoutMs: 20,
    startTimer: startRealTimer,
    signal: new AbortController().signal,
  });

  const isListening = await waited;

  expect(isListening).toBeFalse();
});

test('it returns false when the signal aborts', async () => {
  const abort = new AbortController();

  const waited = waitForPort({
    host: '127.0.0.1',
    port: claimFreePorts(1).take(),
    timeoutMs: 60_000,
    startTimer: startRealTimer,
    signal: abort.signal,
  });

  abort.abort();

  const isListening = await waited;

  expect(isListening).toBeFalse();
});
