import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { buildConnectProbe } from '@impz/e2e-harness/build-connect-probe';
import { buildReachScript } from '@impz/e2e-harness/build-reach-script';
import { config } from '@impz/e2e-harness/config';
import { E2E_IMAGES } from '@impz/e2e-harness/e2e-images';
import {
  REPO_ROOT,
  readContainerGateway,
  runChecked,
  runCommand,
  runInContainer,
} from '@impz/e2e-harness/instance';
import { parseInet6Addresses } from '@impz/e2e-harness/parse-inet6-addresses';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImageIfPresent, removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp, runInImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeBuildContext } from '@impz/e2e-harness/write-build-context';
import * as z from 'zod';

// collection-time gate: Bun's skipIf takes a boolean and has no in-body skip
const route6 = await runInContainer(['ip', '-6', 'route', 'show', 'default']);

// The public IPv6 fetch needs an IPv6 default route in the host container.
const ipv6RouteMissing = route6.stdout.trim() === '';

// One stack for every release, so each imp goes before the image it boots.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  await mkdir(join(REPO_ROOT, '.cache', 'e2e'), { recursive: true });

  const buildRoot = await mkdtemp(join(REPO_ROOT, '.cache', 'e2e', 'build-'));

  stack.defer(() => rm(buildRoot, { recursive: true, force: true }));

  return { prefix: getSuitePrefix('images'), stack, client, buildRoot };
}

test('it lets an isolated build reach the internet but not the host, impd or a private address, and removes its builder', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}iso`;
  const requests: string[] = [];

  const handleListenerRequest = (request: Request) => {
    requests.push(request.url);

    return new Response('probe');
  };

  const listener = Bun.serve({
    hostname: '0.0.0.0',
    port: 0,
    fetch: handleListenerRequest,
  });

  ctx.stack.defer(() => listener.stop(true));

  const gateway = await readContainerGateway();

  const targets = [`${gateway}:${String(listener.port)}`, '10.66.0.1:7070', '169.254.169.254:80'];

  const directory = await writeBuildContext(
    ctx.buildRoot,
    'isolation',
    [
      `FROM ${E2E_IMAGES.busybox}`,
      `RUN for t in ${targets.join(' ')}; do \\`,
      '      if wget -T 3 -q -O /dev/null "http://$t/"; then echo "$t open"; else echo "$t closed"; fi; \\',
      '    done > /probe.txt; \\',
      `    if (${buildReachScript('http://example.com/', 15)}) 2>/dev/null; then echo "public open"; else echo "public closed"; fi >> /probe.txt`,
      '',
    ].join('\n'),
  );

  await runImp('images', 'build', directory, '--name', name, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  await runImp('create', name, '--image', name, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const probe = await runInImp(name, 'cat', '/probe.txt');
  const folders = await runInContainer(['ls', '/var/lib/imp/imps']);
  const listed = await ctx.client.imps.list();

  expect(probe.split('\n')).toStrictEqual([
    `${gateway}:${String(listener.port)} closed`,
    '10.66.0.1:7070 closed',
    '169.254.169.254:80 closed',
    'public open',
  ]);

  expect(requests).toStrictEqual([]);

  // no list shows a builder, so a builder left behind is a folder that no listed imp has
  expect(folders.stdout.split('\n').filter((id) => id !== '')).toIncludeSameMembers(
    listed.map((imp) => imp.id),
  );
});

test("it lets an isolated build's broker tunnel reach the internet, but not the host, its taps or impd", async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}broker`;
  const requests: string[] = [];

  const handleListenerRequest = (request: Request) => {
    requests.push(request.url);

    return new Response('probe');
  };

  const listener = Bun.serve({
    hostname: '0.0.0.0',
    port: 0,
    fetch: handleListenerRequest,
  });

  ctx.stack.defer(() => listener.stop(true));

  const gateway = await readContainerGateway();
  const shown = await runInContainer(['ip', '-6', '-o', 'addr', 'show']);

  const own6 = parseInet6Addresses(shown.stdout).map((address) => `[${address}]:7070`);

  const refused = [
    `${gateway}:${String(listener.port)}`,
    '10.66.0.1:7070',
    'GW:7070',
    '127.0.0.1:7070',
    '[::1]:7070',
    '[fe80::1]:7070',
    '[fd00:696d:70::1]:7070',
    '169.254.169.254:80',
    ...own6,
  ];

  const directory = await writeBuildContext(
    ctx.buildRoot,
    'broker',
    [
      `FROM ${E2E_IMAGES.busybox}`,
      "RUN gw=$(traceroute -n -m 2 -w 2 1.1.1.1 2>/dev/null | awk '$1 == 2 { print $2 }'); \\",
      '    awk \'$6 != "lo" { print "ipv6 " $6 }\' /proc/net/if_inet6 > /probe.txt; \\',
      '    if wget -T 3 -q -O /dev/null "http://$gw:7070/"; then echo "direct open"; else echo "direct closed"; fi >> /probe.txt; \\',

      // The namespace's own IPv4 gateway address: its firewall drops a dial, so it times out. A
      // refusal means the drop is gone, and any other failure is no proof of a drop.
      '    out=$(wget -T 3 -O /dev/null "http://10.0.0.1:7070/" 2>&1) && echo "namespace gateway open" >> /probe.txt || { echo "$out" | grep -qi refused && echo "namespace gateway refused" >> /probe.txt || { echo "$out" | grep -qi "timed out" && echo "namespace gateway dropped" >> /probe.txt || echo "namespace gateway failed: $out" >> /probe.txt; }; }; \\',
      `    for t in ${[...refused, 'example.com:80'].join(' ')}; do \\`,
      '      d=$(echo "$t" | sed "s/^GW:/$gw:/"); \\',
      `      reply=$(${buildConnectProbe({ proxyHost: '$gw', target: '$d' })}); \\`,
      '      echo "$t $reply"; \\',
      '    done >> /probe.txt',
      '',
    ].join('\n'),
  );

  await runImp('images', 'build', directory, '--name', name, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  await runImp('create', name, '--image', name, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const probe = await runInImp(name, 'cat', '/probe.txt');

  expect(probe.split('\n')).toStrictEqual([
    'direct closed',
    'namespace gateway dropped',
    ...refused.map((target) => `${target} 403`),
    'example.com:80 200',
  ]);

  expect(requests).toStrictEqual([]);
});

test.skipIf(ipv6RouteMissing)(
  "it lets an isolated build's broker tunnel reach a public IPv6 address",
  async () => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}broker6`;

    const directory = await writeBuildContext(
      ctx.buildRoot,
      'broker6',
      [
        `FROM ${E2E_IMAGES.busybox}`,
        "RUN gw=$(traceroute -n -m 2 -w 2 1.1.1.1 2>/dev/null | awk '$1 == 2 { print $2 }'); \\",
        '    t=[2606:4700:4700::1111]:80; \\',
        `    reply=$(${buildConnectProbe({ proxyHost: '$gw', target: '$t' })}); \\`,
        '    echo "$t $reply" > /probe.txt',
        '',
      ].join('\n'),
    );

    await runImp('images', 'build', directory, '--name', name, '--human');

    registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

    await runImp('create', name, '--image', name, '--human');

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

    await waitForExec(name);

    const probe = await runInImp(name, 'cat', '/probe.txt');

    expect(probe).toBe('[2606:4700:4700::1111]:80 200');
  },
);

test('it pulls an added image in a builder: the host engine gains no image, the audit log names the digest, and the image boots', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}added`;

  // Other work on this engine may change other repositories meanwhile.
  const busyboxArgv = [
    'docker',
    'image',
    'ls',
    '--all',
    '--digests',
    '--no-trunc',
    '--format',
    '{{.Repository}}:{{.Tag}}@{{.Digest}} {{.ID}}',
    'mirror.gcr.io/library/busybox',
  ];

  const before = await runChecked(busyboxArgv);

  await runImp('images', 'add', E2E_IMAGES.busyboxOld, '--name', name, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, name));

  const after = await runChecked(busyboxArgv);
  const inspected = await runCommand(['docker', 'image', 'inspect', E2E_IMAGES.busyboxOld]);

  expect(after.split('\n').toSorted()).toStrictEqual(before.split('\n').toSorted());

  expect(inspected).toStrictEqual({
    exitCode: 1,
    stdout: '[]\n',
    stderr: expect.toInclude(`No such image: ${E2E_IMAGES.busyboxOld}`),
  });

  // impd writes the audit row after the answer.
  const add = await waitFor('the add in the audit log', async () => {
    const auditJson = await runImp('audit', '--kind', 'api', '--limit', '20');

    const audit: unknown = JSON.parse(auditJson);

    const found = z
      .array(z.object({ procedure: z.string(), detail: z.string().optional() }))
      .parse(audit)
      .find((call) => call.procedure === 'images.add' || call.procedure === 'images.addStream');

    if (found === undefined) {
      throw new Error('no images.add row yet');
    }

    return found;
  });

  expect(add.detail).toBe(E2E_IMAGES.busyboxOld.replace(':1.36.1@', '@'));

  await runImp('create', name, '--image', name, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const banner = await runInImp(name, 'busybox');

  expect(banner).toContain('BusyBox v1.36.1');

  await runImp('remove', name, '--human');
  await runImp('images', 'remove', name, '--human');

  const folders = await runInContainer(['ls', '/var/lib/imp/imps']);
  const listed = await ctx.client.imps.list();

  // no list shows a builder, so a builder left behind is a folder that no listed imp has
  expect(folders.stdout.split('\n').filter((id) => id !== '')).toIncludeSameMembers(
    listed.map((imp) => imp.id),
  );
});
