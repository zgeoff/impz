import { expect, onTestFinished, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { HEADSCALE_IMAGES } from '@impz/scripts/dev/headscale-images';
import { runChecked, runCommand } from './instance';
import { removeDockerNetwork } from './remove-docker-network';
import { HEADSCALE_LOGIN_SERVER, startHeadscale, stopHeadscale } from './start-headscale';
import { waitFor } from './wait-for';
import { writeMetric } from './write-metric';

interface SeenRequest {
  readonly upgrade: string | null;
  readonly host: string | null;
  readonly forwardedHost: string | null;
}

function setupTest() {
  const container = `imp-headscale-${String(process.pid)}-${randomUUID().slice(0, 8)}`;

  // Cleanup runs first in, first out, so this runs before a test's own while
  // its nodes still hold the network.
  onTestFinished(() => removeDockerNetwork({ runCommand }, `${container}-ts`));

  return { container, runners: { runCommand, runChecked } };
}

// One topology for both ports: a tagged peer and caller, and the member. Each probe waits 1 s, as
// a dropped port answers nothing and an open one answers at once.
test('it lets one tag:imp-e2e node reach another on port 7070, and refuses it the port 7071 that a member reaches', async () => {
  const ctx = setupTest();
  const started = performance.now();
  const spans = { headscaleMs: 0, addressesMs: 0, pathsMs: 0, reachMs: 0 };

  const tailnet = await startHeadscale(ctx.runners, ctx.container);

  spans.headscaleMs = Math.round(performance.now() - started);

  const peer = `${ctx.container}-peer`;
  const caller = `${ctx.container}-caller`;

  const startNode = async (name: string): Promise<string> => {
    await runChecked([
      'docker',
      'run',
      '-d',
      '--name',
      name,
      '--network',
      tailnet.network,
      '--cap-add',
      'NET_ADMIN',
      '--device',
      '/dev/net/tun',
      '-e',
      `TS_AUTHKEY=${tailnet.key}`,
      '-e',
      'TS_USERSPACE=false',
      '-e',
      `TS_EXTRA_ARGS=--login-server=${HEADSCALE_LOGIN_SERVER}`,
      HEADSCALE_IMAGES.tailscale,
    ]);

    onTestFinished(() => runCommand(['docker', 'rm', '-f', name]));

    const address = await waitFor(`${name}’s tailnet address`, () =>
      runChecked(['docker', 'exec', name, 'tailscale', 'ip', '-4']),
    );

    return address.trim();
  };

  const [peerIP, callerIP, memberAddress] = await Promise.all([
    startNode(peer),
    startNode(caller),
    runChecked(['docker', 'exec', tailnet.member, 'tailscale', 'ip', '-4']),
  ]);

  spans.addressesMs = Math.round(performance.now() - started);

  await runChecked([
    'docker',
    'exec',
    '-d',
    peer,
    'sh',
    '-c',
    'while true; do echo open | nc -l -p 7071; done',
  ]);

  await runChecked([
    'docker',
    'exec',
    '-d',
    peer,
    'sh',
    '-c',
    'while true; do echo open | nc -l -p 7070; done',
  ]);

  // Disco pings until each node has a direct path to the other. With no DERP relay that tailscaled
  // accepts, a first connection waits about 10 s for its path; the pings bring every path up in
  // about 2 s, side by side.
  const paths: readonly (readonly [string, string])[] = [
    [tailnet.member, peerIP],
    [caller, peerIP],
    [peer, memberAddress.trim()],
    [peer, callerIP],
  ];

  // A node that just joined pings before its netmap holds the other node, and tailscale fails that
  // ping at once with "unknown peer", so each ping runs again until the peer is known.
  await Promise.all(
    paths.map(([from, address]) =>
      waitFor(`${from}’s path to ${address}`, () =>
        runChecked([
          'docker',
          'exec',
          from,
          'tailscale',
          'ping',
          '--c',
          '30',
          '--timeout',
          '1s',
          address,
        ]),
      ),
    ),
  );

  spans.pathsMs = Math.round(performance.now() - started);

  const [, reply] = await Promise.all([
    waitFor('the peer’s port 7071 from the member', async () => {
      const answer = await runCommand([
        'docker',
        'exec',
        tailnet.member,
        'nc',
        '-w',
        '1',
        peerIP,
        '7071',
      ]);

      if (answer.stdout.trim() !== 'open') {
        throw new Error('no answer yet');
      }
    }),
    waitFor('the peer’s port 7070 from the caller', async () => {
      const answer = await runCommand(['docker', 'exec', caller, 'nc', '-w', '1', peerIP, '7070']);

      if (answer.stdout.trim() === '') {
        throw new Error('no answer yet');
      }

      return answer.stdout.trim();
    }),
  ]);

  spans.reachMs = Math.round(performance.now() - started);

  const refused = await runCommand(['docker', 'exec', caller, 'nc', '-w', '1', peerIP, '7071']);

  writeMetric('headscaleSpansMs', spans);

  expect(reply).toBe('open');
  expect(refused.stdout).toBe('');
});

test('it removes Headscale, its member and its network when the run stops it', async () => {
  const ctx = setupTest();

  await startHeadscale(ctx.runners, ctx.container);
  await stopHeadscale(ctx.runners, ctx.container);

  const left = await runCommand([
    'docker',
    'ps',
    '-a',
    '--filter',
    `name=^${ctx.container}-`,
    '--format',
    '{{.Names}}',
  ]);

  const network = await runCommand(['docker', 'network', 'inspect', `${ctx.container}-ts`]);

  expect(left.stdout).toBe('');
  expect(network.exitCode).not.toBe(0);
});

test('it removes a Headscale whose member never started', async () => {
  const ctx = setupTest();

  await startHeadscale(ctx.runners, ctx.container);
  await runChecked(['docker', 'rm', '-f', `${ctx.container}-ts-member`]);
  await stopHeadscale(ctx.runners, ctx.container);

  const left = await runCommand([
    'docker',
    'ps',
    '-a',
    '--filter',
    `name=^${ctx.container}-`,
    '--format',
    '{{.Names}}',
  ]);

  expect(left.stdout).toBe('');
});

// The proxy code of a service is the code of a node-level serve, so what a node-level serve to a
// Unix target hands its backend is what a service's socket gets.
test('it hands a Unix target Host: localhost with the client’s Host in X-Forwarded-Host, and upgrades a WebSocket', async () => {
  const ctx = setupTest();

  // on disk, not on a tmpfs: the container reaches the socket through a bind mount
  const folder = await mkdtemp('/var/tmp/imp-serve-unix-');

  onTestFinished(() => rm(folder, { recursive: true, force: true }));

  const seen: SeenRequest[] = [];

  const backend = Bun.serve({
    unix: join(folder, 'backend.sock'),
    fetch: (request, server) => {
      seen.push({
        upgrade: request.headers.get('upgrade'),
        host: request.headers.get('host'),
        forwardedHost: request.headers.get('x-forwarded-host'),
      });

      return server.upgrade(request) ? undefined : new Response('backend');
    },
    websocket: {
      message: (socket, message) => {
        socket.send(message);
      },
    },
  });

  onTestFinished(() => backend.stop(true));

  const tailnet = await startHeadscale(ctx.runners, ctx.container);

  const startNode = async (name: string, volume: readonly string[]): Promise<string> => {
    await runChecked([
      'docker',
      'run',
      '-d',
      '--name',
      name,
      '--network',
      tailnet.network,
      '--cap-add',
      'NET_ADMIN',
      '--device',
      '/dev/net/tun',
      ...volume,
      '-e',
      `TS_AUTHKEY=${tailnet.key}`,
      '-e',
      'TS_USERSPACE=false',
      '-e',
      `TS_EXTRA_ARGS=--login-server=${HEADSCALE_LOGIN_SERVER}`,
      HEADSCALE_IMAGES.tailscale,
    ]);

    onTestFinished(() => runCommand(['docker', 'rm', '-f', name]));

    const address = await waitFor(`${name}’s tailnet address`, () =>
      runChecked(['docker', 'exec', name, 'tailscale', 'ip', '-4']),
    );

    return address.trim();
  };

  const peer = `${ctx.container}-peer`;
  const caller = `${ctx.container}-caller`;

  const [peerIP, callerIP] = await Promise.all([
    startNode(peer, ['-v', `${folder}:/sockets`]),
    startNode(caller, []),
  ]);

  await runChecked([
    'docker',
    'exec',
    peer,
    'tailscale',
    'serve',
    '--bg',
    '--http=7070',
    'unix:/sockets/backend.sock',
  ]);

  // Disco pings until each node has a direct path to the other. With no DERP relay that tailscaled
  // accepts, a first connection waits for its path; the pings bring both paths up side by side.
  // A path in one direction alone leaves the first request to the serve hanging until it times out.
  const paths: readonly (readonly [string, string])[] = [
    [caller, peerIP],
    [peer, callerIP],
  ];

  // A node that just joined pings before its netmap holds the other node, and tailscale fails that
  // ping at once with "unknown peer", so each ping runs again until the peer is known.
  await Promise.all(
    paths.map(([from, address]) =>
      waitFor(`${from}’s path to ${address}`, () =>
        runChecked([
          'docker',
          'exec',
          from,
          'tailscale',
          'ping',
          '--c',
          '30',
          '--timeout',
          '1s',
          address,
        ]),
      ),
    ),
  );

  // serve answers 404 to a Host that is none of the node's names
  const hostname = await runChecked(['docker', 'exec', peer, 'hostname']);

  const served = `${hostname.trim()}.imp-e2e.test:7070`;

  const upgradeHeaders = [
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${Buffer.from('sixteen byte key').toString('base64')}`,
    'Sec-WebSocket-Version: 13',
  ];

  // busybox wget prints the response's status line and headers to stderr, and may exit non-zero
  // once a 101 leaves it with no body
  const send = async (headers: readonly string[]): Promise<string> => {
    const flags = [`Host: ${served}`, ...headers].map((header) => `--header '${header}'`);

    const answer = await runCommand([
      'docker',
      'exec',
      caller,
      'sh',
      '-c',
      `wget -S -T 3 --tries=1 -O- ${flags.join(' ')} http://${peerIP}:7070/x 2>&1`,
    ]);

    return answer.stdout;
  };

  const plain = await waitFor('the peer’s serve to answer the caller', async () => {
    const answer = await send([]);

    if (!answer.includes('backend')) {
      throw new Error('no answer yet');
    }

    return answer;
  });

  const upgraded = await send(upgradeHeaders);

  expect(plain).toContain('backend');
  expect(upgraded).toContain('HTTP/1.1 101 ');

  expect(seen).toMatchObject([
    { upgrade: null, host: 'localhost', forwardedHost: served },
    { upgrade: 'websocket', host: 'localhost', forwardedHost: served },
  ]);
});

// impd writes a service's two handlers with this set-config call, so this proves the file format, the
// Unix targets and the replacement on the pinned binary
test('it replaces every handler of a service in one set-config, and keeps them when a file is refused', async () => {
  const ctx = setupTest();

  const tailnet = await startHeadscale(ctx.runners, ctx.container);

  const node = `${ctx.container}-node`;

  await runChecked([
    'docker',
    'run',
    '-d',
    '--name',
    node,
    '--network',
    tailnet.network,
    '-e',
    `TS_AUTHKEY=${tailnet.key}`,
    '-e',
    'TS_USERSPACE=true',
    '-e',
    `TS_EXTRA_ARGS=--login-server=${HEADSCALE_LOGIN_SERVER}`,
    HEADSCALE_IMAGES.tailscale,
  ]);

  onTestFinished(() => runCommand(['docker', 'rm', '-f', node]));

  await waitFor(`${node}’s tailnet address`, () =>
    runChecked(['docker', 'exec', node, 'tailscale', 'ip', '-4']),
  );

  const setConfig = (endpoints: Readonly<Record<string, string>>) =>
    runCommand(
      [
        'docker',
        'exec',
        '-i',
        node,
        'tailscale',
        'serve',
        'set-config',
        '--service=svc:box',
        '/dev/stdin',
      ],
      { stdin: JSON.stringify({ version: '0.0.1', endpoints }) },
    );

  const seeded = await setConfig({
    'tcp:80': 'http://127.0.0.1:9',
    'tcp:443': 'https://127.0.0.1:9',
    'tcp:8443': 'https://127.0.0.1:9',
  });

  const written = await setConfig({
    'tcp:80': 'http://unix:/tmp/box.sock',
    'tcp:443': 'https://unix:/tmp/box.sock',
  });

  const refused = await setConfig({ 'tcp:80': 'http://unix:/tmp/other.sock', 'tcp:443': 'unix' });

  const status = await runChecked([
    'docker',
    'exec',
    node,
    'tailscale',
    'serve',
    'status',
    '--json',
  ]);

  expect([seeded.exitCode, written.exitCode, refused.exitCode]).toStrictEqual([0, 0, 1]);

  expect(JSON.parse(status)).toStrictEqual({
    Services: {
      'svc:box': {
        TCP: { '80': { HTTP: true }, '443': { HTTPS: true } },
        Web: {
          'box.imp-e2e.test:80': { Handlers: { '/': { Proxy: 'unix:/tmp/box.sock' } } },
          'box.imp-e2e.test:443': { Handlers: { '/': { Proxy: 'unix:/tmp/box.sock' } } },
        },
      },
    },
  });
});
