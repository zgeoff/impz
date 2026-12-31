import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { startStubCollector } from './start-stub-collector';

test('it takes an export at the endpoint that it sets', async () => {
  startStubCollector();

  const endpoint = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

  invariant(endpoint !== undefined);

  const response = await fetch(`${endpoint}/v1/metrics`, { method: 'POST', body: 'points' });

  expect(response.status).toBe(200);
});

test('it takes the endpoint away and sets it again', () => {
  const collector = startStubCollector();
  const first = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

  collector.turnOff();

  const off = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

  collector.turnOn();

  const second = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

  expect({ first, off, second }).toStrictEqual({
    first: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/u),
    off: undefined,
    second: first,
  });
});
