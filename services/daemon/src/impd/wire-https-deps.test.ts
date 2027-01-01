import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildStubTailscale } from '../test-utils/services/build-stub-tailscale';
import { wireHttpsDeps } from './wire-https-deps';

test.each([
  [{ state: null, ip: null }, null],
  [{ state: 'Stopped', ip: null }, { address: null }],
  [{ state: 'Running', ip: '100.64.0.7' }, { address: '100.64.0.7' }],
])('it reads the tailnet of a host whose Tailscale reports %j as %j', async (status, expected) => {
  const tailscale = buildStubTailscale({ status });

  const deps = wireHttpsDeps(
    { domain: 'imp.test', apiHost: 'imp.test' },
    {
      config: { dataDir: '/nonexistent', tailscaleEnabled: true },
      clock: createFakeClock(),
      fetch,
      readTailscale: tailscale.readTailscale,
    },
  );

  const tailnet = await deps.readTailnet?.();

  expect(tailnet).toStrictEqual(expected);
});

test('it gives no reader of the tailnet on a host without Tailscale', () => {
  const tailscale = buildStubTailscale();

  const deps = wireHttpsDeps(
    { domain: 'imp.test', apiHost: 'imp.test' },
    {
      config: { dataDir: '/nonexistent', tailscaleEnabled: false },
      clock: createFakeClock(),
      fetch,
      readTailscale: tailscale.readTailscale,
    },
  );

  expect(deps.readTailnet).toBeNull();
});
