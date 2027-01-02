import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { readBrokenInvariants } from '../../test-utils/core/read-broken-invariants';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImageContent } from '../../test-utils/platform/seed-image-content';
import { seedImageName } from '../../test-utils/platform/seed-image-name';
import { seedGrant } from '../../test-utils/services/seed-grant';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { RefusalError } from '../errors/refusal-error';
import { buildImpOverBudgetRefusal } from '../host-memory/build-ram-budget-refusal';
import { readImpByName } from '../rows/list-imps';
import { buildRefused } from '../tables/refused';
import type { CallAsk, Check } from '../write-imp/ask';
import type { Imps } from './create-imps';
import { listSlotLeases } from './leases/list-slot-leases';

async function setupTest(boundaries: TestImpdOptions['boundaries'] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { boundaries });

  return harness;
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

test('it keeps the imp’s id through a sleep and a wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const slept = await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);
  const woken = await withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp);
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

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  await expect(withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp)).rejects.toThrowWithMessage(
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

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  await expect(withNamedImp(ctx.db, 'dev', ctx.imps.startImp)).rejects.toThrowWithMessage(
    Error,
    `the image of imp dev, ubuntu is for ${other}, and this host boots ${host} guests`,
  );
});

test('it wakes an imp whose image row has since taken a new digest and another architecture', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);

  const otherArch = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('newer', otherArch);

  await seedImageName(ctx, { from: 'ubuntu', to: 'ubuntu-old' });
  await seedImageName(ctx, { from: 'newer', to: 'ubuntu' });

  const woken = await withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp);

  expect(woken.state).toBe('running');
});

test('it wakes an imp that names no image artifact, with no architecture to check', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);
  await runSql(ctx.db, 'UPDATE imps SET image_artifact_id = NULL WHERE name = ?', ['dev']);

  const woken = await withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp);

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

  await withNamedImp(ctx.db, 'dev', ctx.imps.sleepImp);
  await withNamedImp(ctx.db, 'dev', ctx.imps.wakeImp);

  const after = await listSlotLeases(ctx.db);

  expect(after).toStrictEqual(before);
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
          throw new RefusalError(
            buildImpOverBudgetRefusal('ordinary', {
              budgetMib: 128,
              usedMib: 0,
              requestedMib: 256,
            }),
          );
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
    message:
      'imp shop/pr-142 would share its host label with another imp; choose another name or project',
  },
  {
    held: { name: 'pr-142', project: 'shop' },
    made: { name: 'pr-142--shop', project: null },
    message:
      'imp pr-142--shop would share its host label with another imp; choose another name or project',
  },
])(
  '#createImp refuses $made.name in project $made.project while $held.name holds its host label',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');
    await ctx.imps.createImp(row.held);

    await expect(ctx.imps.createImp(row.made)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: row.message,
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

  const updating = withNamedImp(ctx.db, 'dev', (ask) =>
    ctx.imps.updateImp({ ...ask, by: check }, { project: 'shop' }),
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
  const check: Check = (trx, imp) =>
    ctx.impd.tableCore.transactions.write(trx, async (active) => {
      active.markMutation();

      const values = [ports.shift(), imp.id];

      await runSql(active.db, 'UPDATE imps SET http_port = ? WHERE id = ?', values);

      return null;
    });

  const updating = withNamedImp(ctx.db, 'pr-142', (ask) =>
    ctx.imps.updateImp({ ...ask, by: check }, { project: 'shop' }),
  );

  await expect(updating).rejects.toMatchObject({ code: 'CONFLICT' });

  const after = await readImpByName(ctx.db, 'pr-142');

  expect([after, ports]).toStrictEqual([before, []]);
});

test.each([
  ['readImp', (imps: Imps, ask: CallAsk) => imps.readImp(ask)],
  ['startImp', (imps: Imps, ask: CallAsk) => imps.startImp(ask)],
  ['wakeImp', (imps: Imps, ask: CallAsk) => imps.wakeImp(ask)],
  ['sleepImp', (imps: Imps, ask: CallAsk) => imps.sleepImp(ask)],
  ['stopImp', (imps: Imps, ask: CallAsk) => imps.stopImp(ask)],
  ['updateImp', (imps: Imps, ask: CallAsk) => imps.updateImp(ask, { project: 'shop' })],
  ['destroyImp', (imps: Imps, ask: CallAsk) => imps.destroyImp(ask)],
  ['resizeDisk', (imps: Imps, ask: CallAsk) => imps.resizeDisk(ask, 8)],
  ['withImp', (imps: Imps, ask: CallAsk) => imps.withImp(ask, () => Promise.resolve())],
  [
    'openGuest',
    (imps: Imps, ask: CallAsk) => imps.openGuest(ask, { mode: 'wake', countAs: 'exec' }),
  ],
] as const)(
  'it answers NOT_FOUND to %s for an imp that is gone, and leaves the new imp of its name alone',
  async (_name, command) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const gone = await ctx.imps.createImp({ name: 'dev' });

    const ask: CallAsk = { id: gone.id, by: 'impd', reference: 'dev' };

    await ctx.imps.destroyImp(ask);
    await ctx.imps.createImp({ name: 'dev' });

    const before = await readImpByName(ctx.db, 'dev');
    const answer = await command(ctx.impd.imps, ask);

    expect(answer).toMatchObject({ code: 'NOT_FOUND', data: { kind: 'imp', name: 'dev' } });

    const after = await readImpByName(ctx.db, 'dev');

    expect(after).toStrictEqual(before);
  },
);

test('#createImp keeps one name in two projects at two host labels', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'pr-142', project: 'shop' });

  const second = await ctx.imps.createImp({ name: 'pr-142', project: 'blog' });

  expect(second.project).toBe('blog');
});
