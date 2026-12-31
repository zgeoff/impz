import { expect, mock, test } from 'bun:test';
import { parseServeStatus } from '../../host-net/net/read-serve-ports';
import type { CommandOptions } from '../../platform/process/command-runner';
import { buildStubTailscaleServe } from '../../test-utils/network/build-stub-tailscale-serve';
import { createServiceServe, listServeEntries } from './service-serve';

test('it lists HTTPS on 443 and HTTP on 80 as what a service to a target serves', () => {
  expect(listServeEntries('unix:/run/a.sock')).toStrictEqual([
    'https:443 unix:/run/a.sock',
    'http:80 unix:/run/a.sock',
  ]);
});

test('it writes both handlers of a service in one set-config, from a file on stdin', async () => {
  const run = mock<(argv: readonly string[], options?: CommandOptions) => Promise<string>>(() =>
    Promise.resolve(''),
  );

  const serve = createServiceServe(run, (json) => parseServeStatus(json).services);

  await serve.writeServe('svc:box', '/run/a.sock');

  expect(run.mock.calls).toStrictEqual([
    [
      ['tailscale', 'serve', 'set-config', '--service=svc:box', '/dev/stdin'],
      {
        stdin: JSON.stringify({
          version: '0.0.1',
          endpoints: { 'tcp:80': 'http://unix:/run/a.sock', 'tcp:443': 'https://unix:/run/a.sock' },
        }),
        signal: expect.any(AbortSignal),
      },
    ],
  ]);
});

test('it gives every tailscale command a time limit', async () => {
  const run = mock<(argv: readonly string[], options?: CommandOptions) => Promise<string>>(() =>
    Promise.resolve('{}'),
  );

  const serve = createServiceServe(run, (json) => parseServeStatus(json).services);

  await serve.readServed();
  await serve.writeServe('svc:box', '/run/a.sock');
  await serve.clearServe('svc:box');

  expect(run.mock.calls.map(([, options]) => options?.signal)).toStrictEqual([
    expect.any(AbortSignal),
    expect.any(AbortSignal),
    expect.any(AbortSignal),
  ]);
});

test('it replaces a handler on another port when it writes a service', async () => {
  const tailscale = buildStubTailscaleServe();
  const serve = createServiceServe(tailscale.runChecked, (json) => parseServeStatus(json).services);

  await tailscale.runChecked([
    'tailscale',
    'serve',
    '--service=svc:box',
    '--https=8443',
    'http://127.0.0.1:9',
  ]);

  await serve.writeServe('svc:box', '/run/a.sock');

  const served = await serve.readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', ['http:80 unix:/run/a.sock', 'https:443 unix:/run/a.sock']]]),
  );
});

test('it clears a service’s serve config', async () => {
  const tailscale = buildStubTailscaleServe();
  const serve = createServiceServe(tailscale.runChecked, (json) => parseServeStatus(json).services);

  await serve.clearServe('svc:box');

  expect(tailscale.calls).toStrictEqual([['tailscale', 'serve', 'clear', 'svc:box']]);
});

test('it reads back what it served from tailscale serve status', async () => {
  const tailscale = buildStubTailscaleServe();
  const serve = createServiceServe(tailscale.runChecked, (json) => parseServeStatus(json).services);

  await serve.writeServe('svc:box', '/run/a.sock');

  const served = await serve.readServed();

  expect(served).toStrictEqual(
    new Map([['svc:box', ['http:80 unix:/run/a.sock', 'https:443 unix:/run/a.sock']]]),
  );
});

test('it rejects a read when tailscale serve status fails', async () => {
  const tailscale = buildStubTailscaleServe();
  const serve = createServiceServe(tailscale.runChecked, (json) => parseServeStatus(json).services);

  tailscale.failNext('tailscaled is not running');

  await expect(serve.readServed()).rejects.toThrow('tailscaled is not running');
});
