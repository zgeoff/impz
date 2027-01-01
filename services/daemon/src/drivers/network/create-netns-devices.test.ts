import { expect, test } from 'bun:test';
import type { CommandResult } from '../../platform/process/command-runner';
import { buildMockGuestLink } from '../../test-utils/host-net/build-mock-guest-link';
import { createNetnsDevices } from './create-netns-devices';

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

  await expect(setting).rejects.toThrow(/Command failed/v);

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

  await expect(setting).rejects.toThrow(/line 2: tuntap add tap0 mode tap/v);
});

test('#setupNamespace builds in five commands, the batches fed on stdin', async () => {
  const ctx = setupTest([]);
  const calls: { argv: readonly string[]; stdin: string | undefined }[] = [];

  const devices = createNetnsDevices((argv, options) => {
    calls.push({ argv, stdin: options?.stdin });

    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  });

  await devices.setupNamespace(ctx.plan);

  expect(calls.filter((call) => !call.argv.includes('del'))).toStrictEqual([
    {
      argv: ['ip', '-batch', '-'],
      stdin: 'netns add imp-dev-7\nlink add imp7 type veth peer name veth0 netns imp-dev-7\n',
    },
    {
      argv: ['ip', '-n', 'imp-dev-7', '-batch', '-'],
      stdin: [
        'link set lo up',
        'tuntap add tap0 mode tap',
        'link set tap0 address 06:01:0a:42:00:01',
        'addr add 10.66.0.1/30 dev tap0',
        'addr add 169.254.0.2/32 peer 169.254.0.1/32 dev veth0',
        'link set tap0 up',
        'link set veth0 up',
        'route add default via 169.254.0.1 dev veth0 onlink',
        '',
      ].join('\n'),
    },
    {
      argv: [
        'ip',
        'netns',
        'exec',
        'imp-dev-7',
        'sh',
        '-c',
        expect.stringContaining('\nnft -f -'),
        'sh',
        'net.ipv4.ip_forward=1',
      ],
      stdin: expect.stringContaining('table inet imp_ns {'),
    },
    {
      argv: [
        'sh',
        '-c',
        expect.stringContaining('sysctl -qw'),
        'sh',
        'net.ipv6.conf.imp7.accept_ra=0',
        'net.ipv6.conf.imp7.accept_redirects=0',
      ],
      stdin: undefined,
    },
    {
      argv: ['ip', '-batch', '-'],
      stdin: [
        'addr add 169.254.0.1/32 peer 169.254.0.2/32 dev imp7',
        'link set imp7 up',
        'route replace 10.66.0.30/32 via 169.254.0.2 dev imp7 onlink',
        '',
      ].join('\n'),
    },
  ]);
});

test('#setupNamespace quotes the whole batch when ip fails without naming a line', async () => {
  const ctx = setupTest([]);

  const devices = createNetnsDevices((argv) => {
    const isNamespaceBatch = argv.includes('-n') && argv.includes('-batch');

    return Promise.resolve({
      exitCode: isNamespaceBatch ? 1 : 0,
      stdout: '',
      stderr: isNamespaceBatch
        ? 'Error: any valid prefix is expected rather than "10.66.0.1.9/30".\n'
        : '',
    });
  });

  const setting = devices.setupNamespace({
    ...ctx.plan,
    link: buildMockGuestLink({ ip6: null, gateway6: null, gateway: '10.66.0.1.9' }),
  });

  await expect(setting).rejects.toThrow(
    /any valid prefix is expected[^]*\(batch: link set lo up; tuntap add tap0 mode tap; link set tap0 address 06:01:0a:42:00:01; addr add 10\.66\.0\.1\.9\/30 dev tap0;/v,
  );
});

test('#probeNamespace refuses to report a missing route when the command times out', async () => {
  const ctx = setupTest([]);

  const devices = createNetnsDevices(
    () => Promise.resolve({ exitCode: 143, stdout: '', stderr: 'deadline exceeded' }),
    () => true,
  );

  await expect(devices.probeNamespace(ctx.plan)).rejects.toThrow(/deadline exceeded/v);
});

test('#probeNamespace reports a missing device when a cut build left only a namespace handle', async () => {
  const ctx = setupTest([]);

  const devices = createNetnsDevices(
    () => Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Cannot find device "imp7"\n' }),
    () => true,
  );

  const present = await devices.probeNamespace(ctx.plan);

  expect(present).toBe(false);
});
