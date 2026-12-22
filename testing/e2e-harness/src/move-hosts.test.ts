import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { updateEnv } from '@zgeoff/testing';
import { REPO_ROOT, instance } from './instance';
import type { HostBFixtureDeps } from './move-hosts';
import {
  buildMoveNetwork,
  buildMoveSettings,
  createHostBFixture,
  readMoveHosts,
  readMoveOptions,
} from './move-hosts';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'move-hosts-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const cliDir = join(directory, 'cli');
  const steps: string[] = [];

  const deps: HostBFixtureDeps = {
    cliDir,
    removeLeftovers: () => {
      steps.push('leftovers');

      return Promise.resolve();
    },
    createNetwork: (name, network) => {
      steps.push(`network ${name} ${network.subnet} ${network.gateway}`);

      return Promise.resolve();
    },
    connectHeadscale: (network) => {
      steps.push(`headscale ${network}`);

      return Promise.resolve();
    },
    startHost: (host) => {
      steps.push(`up ${host.container} ${host.env['IMP_DEV_IP'] ?? ''}`);

      return Promise.resolve();
    },
    login: (host, env) => {
      const isStale = existsSync(join(cliDir, 'stale'));

      steps.push(`login ${host.apiUrl} ${env['XDG_CONFIG_HOME'] ?? ''} stale=${String(isStale)}`);

      return Promise.resolve();
    },
    trustEachOther: (host, sourceURL) => {
      steps.push(`trust ${host.container} ${sourceURL ?? 'no url'}`);

      return Promise.resolve();
    },
    trustTargetURL: (host, url) => {
      steps.push(`trust-url ${host.container} ${url}`);

      return Promise.resolve();
    },
    readTailnetURL: (host) => Promise.resolve(`http://${host.container}.tailnet.test:7070`),
    resetHost: (host, prefix) => {
      steps.push(`reset ${host.container} ${prefix}`);

      return Promise.resolve();
    },
    stockImages: (host, images) => {
      steps.push(`stock ${host.container} ${images.join(',')}`);

      return Promise.resolve();
    },
    keep: false,
    removeHost: (host) => {
      steps.push(`remove ${host.container} ${host.dataDir}`);

      return Promise.resolve();
    },
    readLogTail: (host) => Promise.resolve(`the log of ${host.container}`),
    log: (line) => {
      steps.push(`log ${line.trim()}`);
    },
  };

  return { cliDir, steps, deps };
}

test.each([
  [0, '10.100.0.0/24'],
  [1, '10.100.1.0/24'],
  [64, '10.100.64.0/24'],
  [100, '10.100.100.0/24'],
  [255, '10.100.255.0/24'],
  [256, '10.101.0.0/24'],
  [1400, '10.105.120.0/24'],
  [6400, '10.125.0.0/24'],
  [39_935, '10.255.255.0/24'],
])('#buildMoveNetwork gives port offset %d the private network %s', (offset, subnet) => {
  expect(buildMoveNetwork(offset).subnet).toBe(subnet);
});

test('#buildMoveNetwork keeps every move network clear of the imps’ 10.66/16', () => {
  const imps = new BlockList();

  imps.addSubnet('10.66.0.0', 16, 'ipv4');

  const addresses = [0, 1, 64, 100, 255, 256, 1400, 6400, 39_935].map((offset) =>
    buildMoveNetwork(offset).subnet.replace('/24', ''),
  );

  expect(addresses).toSatisfyAll((address: string) => !imps.check(address, 'ipv4'));
});

test('#buildMoveNetwork puts the gateway and both hosts inside the offset’s network', () => {
  expect(buildMoveNetwork(1400)).toStrictEqual({
    subnet: '10.105.120.0/24',
    gateway: '10.105.120.1',
    ipA: '10.105.120.10',
    ipB: '10.105.120.11',
  });
});

test.each([39_936, -1])(
  '#buildMoveNetwork refuses port offset %d, which has no move network',
  (offset) => {
    expect(() => buildMoveNetwork(offset)).toThrowWithMessage(
      Error,
      `no move network for port offset ${String(offset)}`,
    );
  },
);

test('#readMoveHosts names B, its network and the CLI config beside the run’s own instance', () => {
  updateEnv('IMP_DEV_PORT_OFFSET', '1400');

  const hosts = readMoveHosts({ tailnet: 'off' });

  expect(hosts.hostA).toBe(instance);
  expect(hosts.hostB.container).toBe(`${instance.container}-mv-b`);
  expect(hosts.hostB.dataDir).toBe(`${instance.dataDir}-mv-b`);
  expect(hosts.hostB.apiUrl).toBe('http://10.105.120.11:7070');
  expect(hosts.network).toBe(`${instance.container}-mv`);
  expect(hosts.gateway).toBe('10.105.120.1');

  expect(hosts.cliEnv).toStrictEqual({
    XDG_CONFIG_HOME: join(REPO_ROOT, '.cache', 'e2e', `${instance.container}-mv-cli`),
  });
});

test('#readMoveHosts puts B on a ZFS root dataset of its own beside the run’s', () => {
  updateEnv('IMP_STORAGE_BACKEND', 'zfs');
  updateEnv('IMP_ZFS_ROOT', 'impbench42/imp');

  const hosts = readMoveHosts({ tailnet: 'off' });

  expect(hosts.hostB.env['IMP_ZFS_ROOT']).toBe('impbench42/imp-mv-b');
});

test('#readMoveHosts gives B no ZFS root on XFS', () => {
  updateEnv('IMP_ZFS_ROOT', 'impbench42/imp');

  const hosts = readMoveHosts({ tailnet: 'off' });

  expect(hosts.hostB.env).not.toContainKey('IMP_ZFS_ROOT');
});

test('#buildMoveSettings puts A on the move network with the test range and its peer URL', () => {
  expect(buildMoveSettings({ tailnet: 'off' }, 1400)).toStrictEqual({
    IMP_RAM_BUDGET_MIB: '2048',
    IMP_DEFAULT_MEMORY_MIB: '512',
    IMP_E2E: '1',
    IMP_MOVE_TEST_CIDR: '10.105.120.0/24',
    IMP_PEER_URL: 'http://10.105.120.10:7070',
    IMP_DEV_NETWORK: `${instance.container}-mv`,
    IMP_DEV_IP: '10.105.120.10',
  });
});

test('#buildMoveSettings puts A on the move network for a move over Headscale, with no test range', () => {
  expect(buildMoveSettings({ tailnet: 'headscale' }, 1400)).toStrictEqual({
    IMP_RAM_BUDGET_MIB: '2048',
    IMP_DEFAULT_MEMORY_MIB: '512',
    IMP_DEV_NETWORK: `${instance.container}-mv`,
    IMP_DEV_IP: '10.105.120.10',
  });
});

test('#buildMoveSettings gives A the settings a move over Tailscale adds, with no test range', () => {
  const settings = buildMoveSettings(
    { tailnet: 'tailscale', env: { IMP_TAILNET_NAMES: '1' } },
    1400,
  );

  expect(settings).toStrictEqual({
    IMP_TAILNET_NAMES: '1',
    IMP_RAM_BUDGET_MIB: '2048',
    IMP_DEFAULT_MEMORY_MIB: '512',
    IMP_DEV_NETWORK: `${instance.container}-mv`,
    IMP_DEV_IP: '10.105.120.10',
  });
});

test('#readMoveOptions runs host-b off the tailnet', () => {
  expect(readMoveOptions('host-b')).toStrictEqual({ tailnet: 'off' });
});

test('#readMoveOptions runs host-b-tailnet on Headscale without per-imp names', () => {
  expect(readMoveOptions('host-b-tailnet')).toStrictEqual({ tailnet: 'headscale' });
});

test('#readMoveOptions runs host-b-tailnet-names on Tailscale with per-imp names under the test prefix', () => {
  expect(readMoveOptions('host-b-tailnet-names')).toStrictEqual({
    tailnet: 'tailscale',
    env: { IMP_TAILNET_NAMES: '1', IMP_TAILNET_NAME_PREFIX: 'e2e-' },
  });
});

test('#createHostBFixture connects Headscale to the move network before B starts on Headscale', async () => {
  const ctx = await setupTest();

  updateEnv('IMP_DEV_PORT_OFFSET', '1400');

  await createHostBFixture({ tailnet: 'headscale' }, 'e2e-mvt-', ctx.deps).start();

  expect(ctx.steps).toStrictEqual([
    'leftovers',
    `network ${instance.container}-mv 10.105.120.0/24 10.105.120.1`,
    `headscale ${instance.container}-mv`,
    `up ${instance.container}-mv-b 10.105.120.11`,
    `login http://10.105.120.11:7070 ${ctx.cliDir} stale=false`,
    `trust ${instance.container}-mv-b no url`,
    `reset ${instance.container}-mv-b e2e-mvt-`,
    `stock ${instance.container}-mv-b `,
  ]);
});

test('#createHostBFixture starts B on the move network once leftovers are gone, saves it in a fresh CLI config, then resets and stocks it', async () => {
  const ctx = await setupTest();

  updateEnv('IMP_DEV_PORT_OFFSET', '1400');

  await mkdir(ctx.cliDir);
  await writeFile(join(ctx.cliDir, 'stale'), '');
  await createHostBFixture({ tailnet: 'off' }, 'e2e-mv-', ctx.deps).start();

  expect(ctx.steps).toStrictEqual([
    'leftovers',
    `network ${instance.container}-mv 10.105.120.0/24 10.105.120.1`,
    `up ${instance.container}-mv-b 10.105.120.11`,
    `login http://10.105.120.11:7070 ${ctx.cliDir} stale=false`,
    `trust ${instance.container}-mv-b http://10.105.120.10:7070`,
    `reset ${instance.container}-mv-b e2e-mv-`,
    `stock ${instance.container}-mv-b `,
  ]);
});

test('#createHostBFixture makes B from nothing and resets it again when its reset at start fails', async () => {
  const ctx = await setupTest();

  updateEnv('IMP_DEV_PORT_OFFSET', '1400');

  const resets = buildStubAnswerQueue([
    () => Promise.reject(new Error('e2e-mv-cold is moving')),
    () => Promise.resolve(),
  ]);

  await createHostBFixture({ tailnet: 'off' }, 'e2e-mv-', {
    ...ctx.deps,
    resetHost: (host, prefix) => {
      ctx.steps.push(`reset ${host.container} ${prefix}`);

      return resets.next()();
    },
  }).start();

  expect(ctx.steps).toStrictEqual([
    'leftovers',
    `network ${instance.container}-mv 10.105.120.0/24 10.105.120.1`,
    `up ${instance.container}-mv-b 10.105.120.11`,
    `login http://10.105.120.11:7070 ${ctx.cliDir} stale=false`,
    `trust ${instance.container}-mv-b http://10.105.120.10:7070`,
    `reset ${instance.container}-mv-b e2e-mv-`,
    `log ${instance.container}-mv-b could not be reset, so it starts from nothing: e2e-mv-cold is moving`,
    `remove ${instance.container}-mv-b ${instance.dataDir}-mv-b`,
    `up ${instance.container}-mv-b 10.105.120.11`,
    `login http://10.105.120.11:7070 ${ctx.cliDir} stale=false`,
    `trust ${instance.container}-mv-b http://10.105.120.10:7070`,
    `reset ${instance.container}-mv-b e2e-mv-`,
    `stock ${instance.container}-mv-b `,
  ]);
});

test('#createHostBFixture rejects the start when B made from nothing still fails its reset', async () => {
  const ctx = await setupTest();

  const start = createHostBFixture({ tailnet: 'off' }, 'e2e-mv-', {
    ...ctx.deps,
    resetHost: () => Promise.reject(new Error('impd refused the removal')),
  }).start();

  await expect(start).rejects.toThrowWithMessage(Error, 'impd refused the removal');
});

test('#createHostBFixture keeps B’s data under --keep and rejects the start when its reset fails', async () => {
  const ctx = await setupTest();

  const start = createHostBFixture({ tailnet: 'off' }, 'e2e-mv-', {
    ...ctx.deps,
    keep: true,
    resetHost: (host, prefix) => {
      ctx.steps.push(`reset ${host.container} ${prefix}`);

      return Promise.reject(new Error('e2e-mv-cold is moving'));
    },
  }).start();

  await expect(start).rejects.toThrowWithMessage(Error, 'e2e-mv-cold is moving');

  expect(ctx.steps).toStrictEqual([
    'leftovers',
    `network ${instance.container}-mv 10.100.0.0/24 10.100.0.1`,
    `up ${instance.container}-mv-b 10.100.0.11`,
    `login http://10.100.0.11:7070 ${ctx.cliDir} stale=false`,
    `trust ${instance.container}-mv-b http://10.100.0.10:7070`,
    `reset ${instance.container}-mv-b e2e-mv-`,
  ]);
});

test('#createHostBFixture resets B for the suite’s prefix', async () => {
  const ctx = await setupTest();

  await createHostBFixture({ tailnet: 'off' }, 'e2e-mv-', ctx.deps).reset();

  expect(ctx.steps).toStrictEqual([`reset ${instance.container}-mv-b e2e-mv-`]);
});

test('#createHostBFixture reads the log tail of B, not of A', async () => {
  const ctx = await setupTest();
  const tail = await createHostBFixture({ tailnet: 'off' }, 'e2e-mv-', ctx.deps).readLogTail();

  expect(tail).toBe(`the log of ${instance.container}-mv-b`);
});

test('#createHostBFixture stops B and removes its CLI config', async () => {
  const ctx = await setupTest();

  await mkdir(ctx.cliDir);
  await createHostBFixture({ tailnet: 'off' }, 'e2e-mv-', ctx.deps).stop();

  expect(ctx.steps).toStrictEqual(['leftovers']);
  expect(existsSync(ctx.cliDir)).toBeFalse();
});

test('#createHostBFixture builds the suite’s images on B after its reset', async () => {
  const ctx = await setupTest();

  updateEnv('IMP_DEV_PORT_OFFSET', '1400');

  await createHostBFixture({ tailnet: 'off' }, 'e2e-mvs-', ctx.deps, ['e2e-tiny']).start();

  expect(ctx.steps.slice(-2)).toStrictEqual([
    `reset ${instance.container}-mv-b e2e-mvs-`,
    `stock ${instance.container}-mv-b e2e-tiny`,
  ]);
});

test('#createHostBFixture links A to B’s address on the move network after A reboots onto the move setting', async () => {
  const ctx = await setupTest();

  updateEnv('IMP_DEV_PORT_OFFSET', '1400');

  await createHostBFixture({ tailnet: 'off' }, 'e2e-mvs-', ctx.deps).link();

  expect(ctx.steps).toStrictEqual([
    `trust-url ${instance.container}-mv-b http://10.105.120.11:7070`,
  ]);
});

test('#createHostBFixture links each host to the other’s tailnet address on a tailnet', async () => {
  const ctx = await setupTest();

  updateEnv('IMP_DEV_PORT_OFFSET', '1400');

  await createHostBFixture({ tailnet: 'headscale' }, 'e2e-mvt-', ctx.deps).link();

  expect(ctx.steps).toStrictEqual([
    `trust ${instance.container}-mv-b http://${instance.container}.tailnet.test:7070`,
    `trust-url ${instance.container}-mv-b http://${instance.container}-mv-b.tailnet.test:7070`,
  ]);
});
