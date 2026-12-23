import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readImpdLogSince, readToken, runChecked, runCommand } from '@impz/e2e-harness/instance';
import { killImpd } from '@impz/e2e-harness/kill-impd';
import { HOST_B, readMoveHosts } from '@impz/e2e-harness/move-hosts';
import { registerMoveRemoval } from '@impz/e2e-harness/register-move-removal';
import {
  assertState,
  createInstanceClient,
  readImp,
  requireImp,
  runImp,
  runImpWith,
  runShellInImp,
} from '@impz/e2e-harness/run-imp';
import { HOST_A, listAllHosts } from '@impz/e2e-harness/send-host-rpc';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec, writeGuestFile } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = readMoveHosts({ tailnet: 'off', env: { IMP_MOVE_SETS: 'true' } });

  const client = await createInstanceClient();
  const clientB = await createInstanceClient(hosts.hostB);

  return { prefix: getSuitePrefix('moves-sets'), stack, hosts, client, clientB };
}

test('it moves a running imp over a set with one call, and boots it on the target with its disk', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}run`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);
  await writeGuestFile(name, '/root/moved', 'set-ok');

  const out = await runImpWith({ env: ctx.hosts.cliEnv }, 'move', name, HOST_B, '--human');
  const left = await readImp(name);

  expect(out).toContain(`${name}: moved to ${HOST_B}`);
  expect(left).toBeUndefined();

  const row = await requireImp(name, ctx.hosts.hostB);

  expect(row.state).toBe('stopped');

  await runImpWith({ target: ctx.hosts.hostB }, 'start', name, '--human');

  const content = await waitFor(`${name} to boot on B`, () =>
    runImpWith({ target: ctx.hosts.hostB }, 'exec', name, '--', 'cat', '/root/moved'),
  );

  expect(content).toBe('set-ok\n');
});

test('it carries the owner, project and labels of a running imp over a set, and runs it on the target only', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}placed`;
  const ref = `mvs/${name}`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--project',
    'mvs',
    '--label',
    'tier=test',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, ref);

  await waitForExec(ref);

  const before = await ctx.client.imps.get({ name: ref });

  await runImpWith({ env: ctx.hosts.cliEnv }, 'move', ref, HOST_B, '--human');

  const after = await ctx.clientB.imps.get({ name: ref });
  const left = await readImp(ref);
  const running = await readImp(ref, ctx.hosts.hostB);

  expect({
    placement: { owner: after.owner, project: after.project, labels: after.labels },
    left,
    state: running?.state,
  }).toStrictEqual({
    placement: { owner: before.owner, project: 'mvs', labels: { tier: 'test' } },
    left: undefined,
    state: 'stopped',
  });

  expect(before.owner).toBeDefined();
});

test('it moves a stopped imp between two zfs hosts as a zfs-stream, with the file written before it stopped', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}stopped`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);
  await writeGuestFile(name, '/root/kept', 'stopped-ok');
  await runImp('stop', name, '--human');

  const sentAt = new Date();

  const out = await runImpWith({ env: ctx.hosts.cliEnv }, 'move', name, HOST_B, '--human');
  const left = await readImp(name);
  const logB = await readImpdLogSince(sentAt, ctx.hosts.hostB);

  expect({
    out: out.includes(`${name}: moved to ${HOST_B}`),
    left,
    isStream: new RegExp(`imp=${name} fetching set move/\\S+ as zfs-stream`, 'v').test(logB),
  }).toStrictEqual({ out: true, left: undefined, isStream: true });

  await runImpWith({ target: ctx.hosts.hostB }, 'start', name, '--human');

  const content = await waitFor(`${name} to boot on B`, () =>
    runImpWith({ target: ctx.hosts.hostB }, 'exec', name, '--', 'cat', '/root/kept'),
  );

  expect(content).toBe('stopped-ok\n');
});

test('it moves an imp over a set with its two checkpoints, and restores each of them on the target', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}history`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);
  await writeGuestFile(name, '/root/state', 'first');
  await runImp('checkpoints', 'create', name, 'cp1', '--human');
  await writeGuestFile(name, '/root/state', 'second');
  await runImp('checkpoints', 'create', name, 'cp2', '--human');
  await writeGuestFile(name, '/root/state', 'third');
  await runImp('stop', name, '--human');
  await runImpWith({ env: ctx.hosts.cliEnv }, 'move', name, HOST_B, '--human');

  const onB = { target: ctx.hosts.hostB };

  const listed = await ctx.clientB.checkpoints.list({ name });

  await runImpWith(onB, 'checkpoints', 'restore', name, 'cp1', '--human');

  const first = await waitFor(`${name} to boot cp1 on B`, () =>
    runImpWith(onB, 'exec', name, '--', 'cat', '/root/state'),
  );

  await runImpWith(onB, 'checkpoints', 'restore', name, 'cp2', '--human');

  const second = await waitFor(`${name} to boot cp2 on B`, () =>
    runImpWith(onB, 'exec', name, '--', 'cat', '/root/state'),
  );

  expect({
    labels: listed
      .map((checkpoint) => checkpoint.label)
      .toSorted((left, right) => String(left).localeCompare(String(right))),
    first,
    second,
  }).toStrictEqual({ labels: ['cp1', 'cp2'], first: 'first\n', second: 'second\n' });
});

test('it moves a sleeping imp over a set with its memory, and a process that was counting keeps counting on the target', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}warm`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);

  // rate: one count, then a 1 s pause, so the count soon rises on the target without a busy loop
  await runImp(
    'exec',
    name,
    '--',
    'sh',
    '-c',
    '(i=0; while true; do i=$((i+1)); echo $i > /dev/shm/count; sleep 1; done >/dev/null 2>&1 &) ; sync',
  );

  await runImp('sleep', name, '--human');
  await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'));

  const out = await runImpWith({ env: ctx.hosts.cliEnv }, 'move', name, HOST_B, '--human');
  const left = await readImp(name);
  const moved = await requireImp(name, ctx.hosts.hostB);

  const onB = { target: ctx.hosts.hostB };

  const first = await runImpWith(onB, 'exec', name, '--', 'cat', '/dev/shm/count');

  const second = await waitFor(`${name} to count on B`, async () => {
    const next = await runImpWith(onB, 'exec', name, '--', 'cat', '/dev/shm/count');

    expect(Number(next)).toBeGreaterThan(Number(first));

    return next;
  });

  const explained = await runImpWith(onB, 'explain', name, '--human');

  expect(out).toContain(`${name}: moved to ${HOST_B}`);
  expect(left).toBeUndefined();
  expect(moved.state).toBe('sleeping');
  expect(Number(second)).toBeGreaterThan(Number(first));
  expect(explained).toContain('restored from memory');
});

test('it finishes a move over a set when impd on the sender is killed once the set is published, with the file intact', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}killa`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);
  await writeGuestFile(name, '/root/kept', 'sender-killed-ok');

  // random data the receiver takes seconds to fetch, so the kill lands before the accept
  await runShellInImp(name, 'dd if=/dev/urandom of=/root/fill bs=1M count=768 2>/dev/null && sync');
  await runImp('stop', name, '--human');

  // the call ends with the kill, and the receiver carries the move to its commit
  const moving = Promise.allSettled([ctx.client.moves.send({ name, to: HOST_B })]);

  await waitFor(
    `${name} to have a ticket on A`,
    async () => {
      const status = await ctx.client.moves.status({ name });

      if (status.set === undefined || status.set === null) {
        throw new Error('the sender has recorded no ticket');
      }
    },
    { intervalMs: 100 },
  );

  await killImpd(ctx.hosts.hostA);
  await moving;

  // An outcome never goes back to unset, so a ticket with none after the restart had none at the
  // kill: the move was still in flight when impd died.
  const restarted = await ctx.client.moves.status({ name });

  const moved = await waitFor(`${name} to be on B and gone from A`, async () => {
    const left = await readImp(name);
    const row = await readImp(name, ctx.hosts.hostB);

    expect({ left, state: row?.state }).toStrictEqual({ left: undefined, state: 'stopped' });

    return row;
  });

  await runImpWith({ target: ctx.hosts.hostB }, 'start', name, '--human');

  const content = await waitFor(`${name} to boot on B`, () =>
    runImpWith({ target: ctx.hosts.hostB }, 'exec', name, '--', 'cat', '/root/kept'),
  );

  expect(restarted.set?.outcome).toBeNull();
  expect(moved?.state).toBe('stopped');
  expect(content).toBe('sender-killed-ok\n');
});

test('it finishes a move over a set when impd on the receiver is killed while it fetches the set, with the file intact', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}killb`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);
  await writeGuestFile(name, '/root/kept', 'receiver-killed-ok');

  // random data the receiver takes seconds to fetch, so the kill lands inside the fetch
  await runShellInImp(name, 'dd if=/dev/urandom of=/root/fill bs=1M count=768 2>/dev/null && sync');
  await runImp('stop', name, '--human');

  const sentAt = new Date();

  const moving = ctx.client.moves.send({ name, to: HOST_B });

  // B's held disk space is no signal: on ZFS a hold outlives its release by 20 s, so an earlier
  // move's hold is still counted, and B logs this line only once this imp's fetch begins
  await waitFor(
    `B to fetch the set of ${name}`,
    async () => {
      const log = await readImpdLogSince(sentAt, ctx.hosts.hostB);

      if (!log.includes(`imp=${name} fetching set move/`)) {
        throw new Error(`B has not started the fetch of ${name}`);
      }
    },
    { intervalMs: 100, timeoutMs: 30_000 },
  );

  const since = new Date();

  await killImpd(ctx.hosts.hostB);

  const sent = await moving;

  // the restarted impd logs each operation that was still open when the old one died
  const logB = await readImpdLogSince(since, ctx.hosts.hostB);
  const left = await readImp(name);
  const row = await requireImp(name, ctx.hosts.hostB);

  await runImpWith({ target: ctx.hosts.hostB }, 'start', name, '--human');

  const content = await waitFor(`${name} to boot on B`, () =>
    runImpWith({ target: ctx.hosts.hostB }, 'exec', name, '--', 'cat', '/root/kept'),
  );

  expect({ sent, left, state: row.state }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    left: undefined,
    state: 'stopped',
  });

  expect(logB).toContain('of kind move-receive was open at startup');
  expect(content).toBe('receiver-killed-ok\n');
});

test('it lists an imp as sending on A while its set moves, and leaves it on A to boot again after impz move --abort', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}abort`;

  // The move config keeps B alone, and B is paused while the listing runs, so the listing gets a
  // config that holds A alone: ls --all fails on a host that does not answer.
  const configDir = await mkdtemp(join(tmpdir(), 'imp-mvs-a-'));

  ctx.stack.defer(() => rm(configDir, { recursive: true, force: true }));

  const envA = { XDG_CONFIG_HOME: configDir };

  const tokenA = await readToken(ctx.hosts.hostA);

  await runImpWith(
    { stdin: `${tokenA}\n`, env: envA },
    'login',
    ctx.hosts.hostA.apiUrl,
    '--name',
    HOST_A,
    '--human',
  );

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-busybox'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);

  // random data the receiver takes seconds to fetch, so the pause of B lands before its accept
  await runShellInImp(
    name,
    'dd if=/dev/urandom of=/root/fill bs=1M count=1536 2>/dev/null && sync',
  );

  await runImp('stop', name, '--human');

  const sentAt = new Date();

  const moving = Promise.allSettled([ctx.client.moves.send({ name, to: HOST_B })]);

  await waitFor(
    `B to fetch the set of ${name}`,
    async () => {
      const log = await readImpdLogSince(sentAt, ctx.hosts.hostB);

      if (!log.includes(`imp=${name} fetching set move/`)) {
        throw new Error(`B has not started the fetch of ${name}`);
      }
    },
    { intervalMs: 100, timeoutMs: 30_000 },
  );

  // A paused B cannot accept, so A keeps the imp as sending however fast the fetch runs. The
  // deferred unpause frees B when an assertion fails first; after the unpause below it fails
  // unchecked.
  const containerCLI = ctx.hosts.hostB.containerCLI;

  await runChecked([containerCLI, 'pause', ctx.hosts.hostB.container]);

  ctx.stack.defer(async () => {
    await runCommand([containerCLI, 'unpause', ctx.hosts.hostB.container]);
  });

  const during = await listAllHosts(envA, name);

  const out = await runImpWith(
    { env: ctx.hosts.cliEnv },
    'move',
    name,
    HOST_B,
    '--abort',
    '--human',
  );

  await runChecked([containerCLI, 'unpause', ctx.hosts.hostB.container]);
  await moving;

  await waitFor(`${name} to be gone from B`, async () => {
    const onTarget = await readImp(name, ctx.hosts.hostB);

    expect(onTarget).toBeUndefined();
  });

  await runImp('start', name, '--human');
  await waitFor(`${name} to boot on A`, () => assertState(name, 'running'));

  expect(during.imps.filter((imp) => imp.host === HOST_A)).toStrictEqual([
    { host: HOST_A, name, move: 'sending' },
  ]);

  expect(out).toContain('move aborted; it stays here');
});
