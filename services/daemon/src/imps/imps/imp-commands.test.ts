import { expect, mock, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { buildImpOverBudgetError } from '../../core/host-memory/ram-budget-error';
import { listSlotLeases } from '../../core/life/leases/list-slot-leases';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Check } from '../../core/write-imp/ask';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { readImpByName } from '../../platform/db/list-imps';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImageContent } from '../../test-utils/platform/seed-image-content';
import { seedImageName } from '../../test-utils/platform/seed-image-name';
import { seedGrant } from '../../test-utils/secrets/seed-grant';
import { buildStubMounts } from '../../test-utils/vm/build-stub-mounts';
import { buildStubUidProcesses } from '../../test-utils/vm/build-stub-uid-processes';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createJails } from '../../vm/backends/firecracker/create-jails';

async function setupTest(boundaries: TestImpdOptions['boundaries'] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const chrootBase = mkdtempSync(join(tmpdir(), 'imp-commands-jail-'));

  stack.defer(() => {
    rmSync(chrootBase, { recursive: true, force: true });
  });

  const processes = buildStubUidProcesses();
  const mounts = buildStubMounts();

  const jails = createJails({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase,
    run: mounts.run,
    readMounts: mounts.readMounts,
    ...processes.deps,
  });

  const harness = await startTestImpd(stack, { boundaries, jails });

  return Object.assign(harness, { chrootBase, processes });
}

test('it logs the create of an imp named like an area under the imps area, with the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'gc' });

  expect(ctx.logs).toContainEqual(expect.toStartWith('INFO impd.imps imp=gc created in '));
  expect(ctx.logs).not.toContainEqual(expect.toInclude(' impd.gc '));
});

test('it keeps the digest an imp cloned from after its image row takes a new digest', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  await ctx.imps.createImp({ name: 'dev' });

  await seedImageContent(ctx, image.id, {
    ref: image.ref,
    digest: `sha256:${'e'.repeat(64)}`,
    sizeBytes: image.sizeBytes,
  });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.imageDigest).toBe(image.digest);
});

test('it removes the tap an imp booted with when it destroys the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const [booted] = ctx.taps;

  invariant(booted !== undefined);

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  expect(ctx.removedTaps).toStrictEqual([booted]);
});

test('it removes the jail of a stopped imp that holds no VM when it destroys the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  const jail = join(ctx.chrootBase, 'firecracker', created.id);

  mkdirSync(join(jail, 'root'), { recursive: true });

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  expect(existsSync(jail)).toBeFalse();
});

test('it keeps the imp’s id through a sleep and a wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const slept = await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });
  const woken = await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });
  const record = await readImpByName(ctx.db, 'dev');

  expect([slept.state, woken.state]).toStrictEqual(['sleeping', 'running']);
  expect([slept.id, woken.id, record?.id]).toStrictEqual([created.id, created.id, created.id]);
});

test('it refuses to create an imp from an image of another architecture, naming both', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('foreign', other);

  await expect(ctx.imps.createImp({ name: 'dev', image: 'foreign' })).rejects.toThrowWithMessage(
    Error,
    `image foreign is for ${other}, and this host boots ${host} guests`,
  );
});

test('it refuses to wake an imp whose disk came from an image of another architecture, naming both', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('ubuntu');

  const foreign = await ctx.createTestImage('foreign', other);

  await ctx.imps.createImp({
    name: 'dev',
    imageDigest: foreign.digest,
    imageArtifactId: foreign.id,
  });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  await expect(ctx.imps.wakeImp({ kind: 'name', name: 'dev' })).rejects.toThrowWithMessage(
    Error,
    `the image of imp dev, ubuntu is for ${other}, and this host boots ${host} guests`,
  );
});

test('it refuses to start a stopped imp whose disk came from an image of another architecture, naming both', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('ubuntu');

  const foreign = await ctx.createTestImage('foreign', other);

  await ctx.imps.createImp({
    name: 'dev',
    imageDigest: foreign.digest,
    imageArtifactId: foreign.id,
  });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  await expect(ctx.imps.startImp({ kind: 'name', name: 'dev' })).rejects.toThrowWithMessage(
    Error,
    `the image of imp dev, ubuntu is for ${other}, and this host boots ${host} guests`,
  );
});

test('it wakes an imp whose image row has since taken a new digest and another architecture', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  const otherArch = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('newer', otherArch);

  await seedImageName(ctx, { from: 'ubuntu', to: 'ubuntu-old' });
  await seedImageName(ctx, { from: 'newer', to: 'ubuntu' });

  const woken = await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  expect(woken.state).toBe('running');
});

test('it wakes an imp that names no image artifact, with no architecture to check', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  await runSql(ctx.db, 'UPDATE imps SET image_artifact_id = NULL WHERE name = ?', ['dev']);

  const woken = await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  expect(woken.state).toBe('running');
});

test('it shows an imp that names no image as made from an unknown image', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  await runSql(ctx.db, 'UPDATE imps SET image_name = NULL WHERE name = ?', ['dev']);

  const shown = await ctx.client.imps.get({ name: 'dev' });

  expect(shown.image).toBe('unknown');
});

test('it holds the slot of a booted imp with an open host-tap lease on the tap it booted with', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const leases = await listSlotLeases(ctx.db);

  expect(leases).toMatchObject([
    {
      slot: created.slot,
      impId: created.id,
      state: 'open',
      attachment: { kind: 'host-tap', tap: `imp${String(created.slot)}` },
    },
  ]);
});

test('it keeps the lease of an imp through a sleep and a wake, and writes no second one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const before = await listSlotLeases(ctx.db);

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });
  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  const after = await listSlotLeases(ctx.db);

  expect(after).toStrictEqual(before);
});

test('it destroys an imp without waiting for a part that is slow to let its slot go, and frees the slot when the part has', async () => {
  const slow = Promise.withResolvers<void>();
  const freeSlot = mock(() => slow.promise);

  const ctx = await setupTest({
    startParts: [{ name: 'traffic', hooks: { afterSlotFreed: freeSlot } }],
  });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  const held = await listSlotLeases(ctx.db);

  slow.resolve();

  await waitFor(async () => {
    const leases = await listSlotLeases(ctx.db);

    expect(leases).toStrictEqual([]);
  });

  expect([held.map((lease) => lease.state), freeSlot.mock.calls.length]).toStrictEqual([
    ['retiring'],
    1,
  ]);
});

test('it undoes a create that a feature refuses', async () => {
  const ctx = await setupTest({
    startParts: [
      {
        name: 'traffic',
        hookCodes: { start: ['PRECONDITION_FAILED'] },
        hooks: {
          beforeStart: (imp) =>
            Promise.resolve(buildRefused('PRECONDITION_FAILED', `no traffic for ${imp.name}`)),
        },
      },
    ],
  });

  await ctx.createTestImage('ubuntu');

  const refused = createReadyImp(ctx.client, { name: 'dev' });

  await expect(refused).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'no traffic for dev',
  });

  await waitFor(async () => {
    const leases = await listSlotLeases(ctx.db);

    expect(leases).toStrictEqual([]);
  });

  const imp = await readImpByName(ctx.db, 'dev');
  const [create] = await readOperationsOfKind(ctx.db, 'imp.new');

  invariant(typeof create?.targetId === 'string');

  expect({
    create: create.state,
    imp,
    disk: existsSync(ctx.storage.resolveImpPaths(create.targetId).disk),
    alive: ctx.fake.alive.size,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({ create: 'failed', imp: undefined, disk: false, alive: 0, broken: [] });
});

test('it removes the tap and the lease of an imp when a refusal comes after its tap was set up', async () => {
  const ctx = await setupTest({
    host: {
      memoryLimit: {
        setGuestMib: () => {
          throw buildImpOverBudgetError('ordinary', {
            budgetMib: 128,
            usedMib: 0,
            requestedMib: 256,
          });
        },
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const refused = createReadyImp(ctx.client, { name: 'dev', memoryMib: 256 });

  await expect(refused).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  await waitFor(async () => {
    const leases = await listSlotLeases(ctx.db);

    expect(leases).toStrictEqual([]);
  });

  expect([ctx.taps, ctx.removedTaps]).toStrictEqual([['imp0'], ['imp0']]);
});

test('it lets the egress rules and connections go when it releases a lease, and keeps the port and the certificate of the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  const agentStack = new AsyncDisposableStack();

  onTestFinished(() => agentStack.disposeAsync());

  await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: agentStack,
  });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });

  await seedGrant(ctx, 'dev', 'gh');

  const first = await ctx.imps.openExec('dev', { argv: ['true'], tty: false, require: ['broker'] });

  first.close();

  const [lease] = await listSlotLeases(ctx.db);

  invariant(lease !== undefined, 'the imp holds a lease');

  const port = ctx.impd.proxy.readImpPort(imp.id);

  invariant(port !== null, 'the imp has a wake proxy listener');

  await ctx.imps.guestNetwork.releaseSlot(lease);

  const second = await ctx.imps.openExec('dev', {
    argv: ['true'],
    tty: false,
    require: ['broker'],
  });

  second.close();

  const lastTable = ctx.nftScripts.findLast((script) => script.startsWith('table'));

  expect([
    ctx.flushed,
    lastTable?.includes('slot0'),
    ctx.bundleInstalls,
    ctx.impd.proxy.readImpPort(imp.id),
  ]).toStrictEqual([[lease.outsideIp], false, [expect.any(String)], port]);
});

test.each([
  {
    held: { name: 'pr-142--shop', project: null },
    made: { name: 'pr-142', project: 'shop' },
    message: 'imp shop/pr-142 would share its host label with imp pr-142--shop',
  },
  {
    held: { name: 'pr-142', project: 'shop' },
    made: { name: 'pr-142--shop', project: null },
    message: 'imp pr-142--shop would share its host label with imp shop/pr-142',
  },
])(
  '#createImp refuses $made.name in project $made.project while $held.name holds its host label',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');
    await ctx.imps.createImp(row.held);

    await expect(ctx.imps.createImp(row.made)).rejects.toMatchObject({
      code: 'CONFLICT',
      fullMessage: row.message,
    });
  },
);

test('#updateImp refuses a caller whose rights end after the turn checked them, and changes nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const before = await readImpByName(ctx.db, 'dev');

  const refused = buildRefused('FORBIDDEN', 'this caller may not manage the imp');
  const answers = [null, refused];

  const check: Check = () => {
    const [answer = null] = answers.splice(0, 1);

    return Promise.resolve(answer);
  };

  const updating = ctx.imps.updateImp(
    { kind: 'name', name: 'dev', by: check },
    { project: 'shop' },
  );

  await expect(updating).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const after = await readImpByName(ctx.db, 'dev');

  expect([after, answers]).toStrictEqual([before, []]);
});

test('#updateImp runs its second check in the transaction that writes the settings', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'pr-142--shop' });
  await ctx.imps.createImp({ name: 'pr-142' });

  const before = await readImpByName(ctx.db, 'pr-142');

  const ports = [before?.httpPort, 9999];

  // what the second check writes goes with the settings, which the other imp's host label refuses
  const check: Check = async (trx, imp) => {
    const queries = ctx.impd.tableCore.readLegacyQueries(trx);

    await runSql(queries, 'UPDATE imps SET http_port = ? WHERE id = ?', [ports.shift(), imp.id]);

    return null;
  };

  const updating = ctx.imps.updateImp(
    { kind: 'name', name: 'pr-142', by: check },
    { project: 'shop' },
  );

  await expect(updating).rejects.toMatchObject({ code: 'CONFLICT' });

  const after = await readImpByName(ctx.db, 'pr-142');

  expect([after, ports]).toStrictEqual([before, []]);
});

test('it lets only the removal claim owner remove its stopped imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  await ctx.client.imps.stop({ name: 'reed' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('handed-over');

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const result = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token,
        ownerMay: 'remove',
        isHidden: true,
        refusal: buildRefused('MOVED', 'Another host owns this imp.'),
      }),
    );

    invariant(!isRefused(result));
  });

  await expect(ctx.imps.destroyImpId(imp.id)).rejects.toMatchObject({ code: 'MOVED' });

  await ctx.imps.destroyImpId(imp.id, token);

  const left = await core.imps.listImps('all');

  expect(left).toStrictEqual([]);
});

test('it removes the imp once a create under way when its destroy was issued has booted', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const gate = ctx.fake.hold('boot');
  const creating = ctx.imps.createImp({ name: 'dev' });

  await gate.reached;

  const found = await readImpByName(ctx.db, 'dev');

  invariant(found);

  const destroying = ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(found.id)).toBe(2);
  });

  gate.release();

  const created = await creating;

  await destroying;

  const left = await readImpByName(ctx.db, 'dev');

  expect(created.state).toBe('running');
  expect(left).toBeUndefined();
  expect(ctx.fake.alive.size).toBe(0);
});

test('it removes a running imp whose VM takes long to exit on the first call', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.processes.ownRoot(join(ctx.chrootBase, 'firecracker', imp.id, 'root'), 900_001);
  ctx.processes.start(900_001, 4242);

  // Firecracker takes this long to free many GiB of guest memory, past the
  // scans in which a process that still runs counts as surviving its kills.
  ctx.processes.exitSlowly(4242, 200);

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  const left = await readImpByName(ctx.db, 'dev');

  expect(left).toBeUndefined();
});

test('it lists the imps while a removal waits for its VM to exit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.processes.ownRoot(join(ctx.chrootBase, 'firecracker', imp.id, 'root'), 900_001);
  ctx.processes.start(900_001, 4242);
  ctx.processes.exitSlowly(4242, 200);

  const pause = ctx.processes.holdPause(100);
  const removing = ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  await Promise.race([pause.reached, removing]);

  const listed = await ctx.imps.listImps();

  pause.release();

  await removing;

  expect(listed).toPartiallyContain({ name: 'dev', state: 'running' });
});

test('#createImp keeps one name in two projects at two host labels', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'pr-142', project: 'shop' });

  const second = await ctx.imps.createImp({ name: 'pr-142', project: 'blog' });

  expect(second.project).toBe('blog');
});
