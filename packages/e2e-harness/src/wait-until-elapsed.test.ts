import { expect, test } from 'bun:test';
import { waitUntilElapsed } from './wait-until-elapsed';

test('#waitUntilElapsed resolves only after the dwell has passed', async () => {
  const startMs = performance.now();

  await waitUntilElapsed(250);

  expect(performance.now() - startMs).toBeGreaterThanOrEqual(250);
});
