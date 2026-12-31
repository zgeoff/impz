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

test('it takes the endpoint away when it is turned off', () => {
  const collector = startStubCollector();

  collector.turnOff();

  expect(process.env['OTEL_EXPORTER_OTLP_ENDPOINT']).toBeUndefined();
});

test('it sets the same endpoint when it is turned on again', () => {
  const collector = startStubCollector();
  const first = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

  collector.turnOff();
  collector.turnOn();

  invariant(first !== undefined);

  expect(process.env['OTEL_EXPORTER_OTLP_ENDPOINT']).toBe(first);
});
