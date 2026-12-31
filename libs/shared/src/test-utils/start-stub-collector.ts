import { onTestFinished } from 'bun:test';
import { updateEnv } from '@zgeoff/testing';

const ENDPOINT = 'OTEL_EXPORTER_OTLP_ENDPOINT';

// A collector that takes every export, set as the endpoint for the rest of the test
export function startStubCollector() {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(null, { status: 200 }),
  });

  onTestFinished(() => server.stop(true));

  const endpoint = `http://127.0.0.1:${String(server.port)}`;

  const turnOn = (): void => {
    updateEnv(ENDPOINT, endpoint);
  };

  turnOn();

  return {
    turnOn,
    turnOff: () => {
      updateEnv(ENDPOINT, undefined);
    },
  };
}
