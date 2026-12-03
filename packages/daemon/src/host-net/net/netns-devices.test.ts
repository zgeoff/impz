import { expect, test } from 'bun:test';
import type { CommandResult } from '../../platform/process/run-command';
import { buildMockGuestLink } from '../../test-utils/host-net/build-mock-guest-link';
import { createNetnsDevices } from './netns-devices';

function setupTest(routes: readonly string[]) {
  const commands: string[] = [];

  const run = (argv: readonly string[]): Promise<CommandResult> => {
    const command = argv.join(' ');

    commands.push(command);

    const stdout = routes.some((route) => command.includes(route)) ? 'a route\n' : '';

    return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
  };

  return {
    commands,
    plan: {
      netns: 'imp-dev-7',
      hostIf: 'imp7',
      owner: null,
      link: buildMockGuestLink({ ip6: null, gateway6: null }),
      outsideIp: '10.66.0.30',
      outsideIp6: null,
      ports: { broker: 7000, resolver: 7053, hostTcp: [] },
      isOpen: true,
    },
    devices: (isFilePresent: boolean) => createNetnsDevices(run, () => isFilePresent),
  };
}

test('#probeNamespace finds a namespace whose handle and routes stand', async () => {
  const ctx = setupTest(['10.66.0.30/32']);

  const found = await ctx.devices(true).probeNamespace(ctx.plan);

  expect(found).toBe(true);
});

test('#probeNamespace misses a namespace that a crash cut before its routes', async () => {
  const ctx = setupTest([]);

  const found = await ctx.devices(true).probeNamespace(ctx.plan);

  expect(found).toBe(false);
});

test('#probeNamespace misses a namespace whose handle is gone', async () => {
  const ctx = setupTest(['10.66.0.30/32']);

  const found = await ctx.devices(false).probeNamespace(ctx.plan);

  expect(found).toBe(false);
});

test('#probeNamespace misses a namespace that has its IPv4 route and no IPv6 one', async () => {
  const ctx = setupTest(['10.66.0.30/32']);

  const found = await ctx
    .devices(true)
    .probeNamespace({ ...ctx.plan, link: buildMockGuestLink(), outsideIp6: 'fd00::1e' });

  expect(found).toBe(false);
});

test('#setupNamespace removes what stands, then builds, and removes what it built when a batch fails', async () => {
  const ctx = setupTest([]);
  const commands: string[] = [];

  const devices = createNetnsDevices((argv) => {
    commands.push(argv.join(' '));

    const isNamespaceBatch = argv.includes('-n') && argv.includes('-batch');

    return Promise.resolve({
      exitCode: isNamespaceBatch ? 1 : 0,
      stdout: '',
      stderr: isNamespaceBatch ? 'Command failed -:2\n' : '',
    });
  });

  const setting = devices.setupNamespace(ctx.plan);

  expect(setting).rejects.toThrow(/Command failed/v);

  await setting.catch(() => {});

  expect(commands.filter((command) => command.includes('del'))).toStrictEqual([
    'ip link del imp7',
    'ip netns del imp-dev-7',
    'ip link del imp7',
    'ip netns del imp-dev-7',
  ]);
});

test('#setupNamespace names the failed line of a batch in its error', async () => {
  const ctx = setupTest([]);

  const devices = createNetnsDevices((argv) => {
    const isNamespaceBatch = argv.includes('-n') && argv.includes('-batch');

    return Promise.resolve({
      exitCode: isNamespaceBatch ? 1 : 0,
      stdout: '',
      stderr: isNamespaceBatch ? 'Command failed -:2\n' : '',
    });
  });

  const setting = devices.setupNamespace(ctx.plan);

  expect(setting).rejects.toThrow(/line 2: tuntap add tap0 mode tap/v);

  await setting.catch(() => {});
});

test('#setupNamespace builds in five commands, the batches fed on stdin', async () => {
  const ctx = setupTest([]);

  const devices = createNetnsDevices((argv) => {
    ctx.commands.push(argv.join(' ').slice(0, 24));

    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  });

  await devices.setupNamespace(ctx.plan);

  expect(ctx.commands.filter((command) => !command.includes(' del '))).toStrictEqual([
    'ip -batch -',
    'ip -n imp-dev-7 -batch -',
    'ip netns exec imp-dev-7 ',
    'sh -c for pair in "$@"; ',
    'ip -batch -',
  ]);
});
