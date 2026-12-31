import { expect, onTestFinished, test } from 'bun:test';
import {
  checkHostHasHugePagePool,
  readFreeHugePages,
  readHandlerPid,
  readPoolCap,
  readVmHugetlbMib,
} from '@impz/e2e-harness/build-huge-page-settings';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readImpdLogSince, runInContainer } from '@impz/e2e-harness/instance';
import { readPluggedMib } from '@impz/e2e-harness/read-mem-total-mib';
import {
  removeShapeTemplates,
  waitForShapeTemplate,
} from '@impz/e2e-harness/read-shape-template-keys';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  requireImp,
  runImp,
  runInImp,
  runShellInImp,
} from '@impz/e2e-harness/run-imp';
import { JOURNEY_TIMEOUT_MS, getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { waitForSteadyReading } from '@impz/e2e-harness/wait-for-steady-reading';
import { writeMetric } from '@impz/e2e-harness/write-metric';

// Each test boots a memory size of its own, so a template one test leaves
// under --keep is no other test's.

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('huge-pages'), stack, client };
}

test.skipIf(!checkHostHasHugePagePool())(
  'it boots an imp on huge pages and wakes it through its page handler, its memory kept',
  async () => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}wake`;

    await runImp(
      'create',
      name,
      '--image',
      resolveImageName('e2e-tiny'),
      '--memory',
      '256m',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

    await waitForExec(name);

    const bootedMib = await readVmHugetlbMib(name);

    // tmpfs lives in guest RAM, so only the restored memory can bring it back,
    // and random bytes across several huge pages show a page served wrong
    const asleepSum = await runShellInImp(
      name,
      'dd if=/dev/urandom of=/dev/shm/sentinel bs=1M count=8 2>/dev/null && sha256sum /dev/shm/sentinel',
    );

    await runImp('sleep', name, '--human');

    const wokenSum = await runShellInImp(name, 'sha256sum /dev/shm/sentinel');
    const wokenMib = await readVmHugetlbMib(name);
    const handlerPid = await readHandlerPid(name);

    writeMetric('huge_pages_hugetlb_mib', { booted: bootedMib, woken: wokenMib });

    expect(bootedMib).toBeGreaterThan(0);
    expect(wokenSum).toBe(asleepSum);
    expect(wokenMib).toBeGreaterThan(0);
    expect(handlerPid).not.toBeNull();
  },
);

test.skipIf(!checkHostHasHugePagePool())(
  'it restores a boot template on huge pages through a page handler',
  async () => {
    const ctx = await setupTest();

    const image = resolveImageName('e2e-tiny');
    const first = `${ctx.prefix}tpl-a`;
    const spare = `${ctx.prefix}tpl-x`;
    const restored = `${ctx.prefix}tpl-b`;

    registerRemoval(ctx.stack, config.keep, () => removeShapeTemplates(258));

    await removeShapeTemplates(258);
    await runImp('create', first, '--image', image, '--memory', '258', '--cpus', '1', '--human');

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, first));

    await waitForExec(first);
    await runImp('remove', first, '--human');
    await runImp('create', spare, '--image', image, '--memory', '258', '--cpus', '1', '--human');

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, spare));

    await waitForExec(spare);
    await runImp('remove', spare, '--human');
    await waitForShapeTemplate(258);
    await runImp('create', restored, '--image', image, '--memory', '258', '--cpus', '1', '--human');

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, restored));

    await waitForExec(restored);

    const hostname = await runInImp(restored, 'hostname');
    const handlerPid = await readHandlerPid(restored);
    const hugetlbMib = await readVmHugetlbMib(restored);

    writeMetric('huge_pages_restored_hugetlb_mib', hugetlbMib);

    expect(hostname).toBe(restored);
    expect(handlerPid).not.toBeNull();
    expect(hugetlbMib).toBeGreaterThan(0);
  },
);

test.skipIf(!checkHostHasHugePagePool())(
  'it stops the VM of an imp whose page handler dies, and leaves no Firecracker waiting on it',
  async () => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}crash`;

    await runImp(
      'create',
      name,
      '--image',
      resolveImageName('e2e-tiny'),
      '--memory',
      '256m',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

    await waitForExec(name);
    await runImp('sleep', name, '--human');
    await runInImp(name, 'true');

    const imp = await requireImp(name);
    const handlerPid = await readHandlerPid(name);

    if (handlerPid === null) {
      throw new Error(`${name} woke with no page handler`);
    }

    await runInContainer(['kill', '-KILL', handlerPid]);

    const state = await waitFor(
      `${name} to stop once its page handler is gone`,
      async () => {
        const row = await requireImp(name);

        const vm = await runInContainer([
          'sh',
          '-c',
          `kill -0 "$(cat /var/lib/imp/imps/${imp.id}/run/pid)"`,
        ]);

        if (row.state === 'running' || vm.exitCode === 0) {
          throw new Error(
            `${name} is ${row.state}, its Firecracker alive: ${String(vm.exitCode === 0)}`,
          );
        }

        return row.state;
      },
      { timeoutMs: 30_000, intervalMs: 500 },
    );

    expect(state).not.toBe('running');
  },
);

// 256 MiB that grows to 768 charges 768 MiB of the pool, under what CI reserves. The guest must
// plug two steps, so that an idle shrink can free a whole one.
test.skipIf(!checkHostHasHugePagePool())(
  'it grows an elastic imp on the pool, keeps the grown memory through a sleep, and gives the pages back',
  async () => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}elastic`;
    const freeBefore = readFreeHugePages();

    await runImp(
      'create',
      name,
      '--image',
      resolveImageName('e2e-tiny'),
      '--memory',
      '256',
      '--max-memory',
      '768',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

    await waitForExec(name);
    await holdImp(name);

    const imp = await requireImp(name);
    const bootedCap = await readPoolCap(imp);
    const bootedMib = await readVmHugetlbMib(name);

    // 420 MiB of random bytes is more than one step holds, and shows a grown page served wrong.
    // rate: at most 30 MiB a second, which lets the guest grow ahead of the fill
    const filledSum = await runShellInImp(
      name,
      'mkdir -p /mnt/fill && mount -t tmpfs -o size=500m tmpfs /mnt/fill && ' +
        'i=0; while [ $i -lt 14 ]; do dd if=/dev/urandom of=/mnt/fill/$i bs=1M count=30 2>/dev/null || exit 1; i=$((i+1)); sleep 1; done; ' +
        'cat /mnt/fill/* | sha256sum',
    );

    const grownPluggedMib = await readPluggedMib(name);
    const grownMib = await readVmHugetlbMib(name);
    const grownCap = await readPoolCap(imp);

    const freeGrown = readFreeHugePages();

    await runImp('sleep', name, '--human');

    await waitFor(`${name}'s pool pages to come back once it sleeps`, () => {
      expect(readFreeHugePages()).toBeGreaterThanOrEqual(freeBefore);
    });

    const wokenSum = await runShellInImp(name, 'cat /mnt/fill/* | sha256sum');
    const wokenMib = await readVmHugetlbMib(name);
    const wokenCap = await readPoolCap(imp);
    const handlerPid = await readHandlerPid(name);

    const freeWoken = readFreeHugePages();

    // 1 MiB of one file stays, so the guest still holds a pattern after the shrink
    await holdImp(name);

    const keptSum = await runShellInImp(
      name,
      'head -c 1048576 /mnt/fill/9 > /mnt/fill/keep && rm -f /mnt/fill/[0-9]* && sha256sum /mnt/fill/keep',
    );

    await waitFor(
      `${name} to unplug the memory it freed`,
      async () => {
        const pluggedMib = await readPluggedMib(name);

        expect(pluggedMib).toBeLessThanOrEqual(256);
      },
      { timeoutMs: 30_000, intervalMs: 1000 },
    );

    const freeShrunk = readFreeHugePages();

    await runImp('sleep', name, '--human');

    const sleptAgainSum = await runShellInImp(name, 'sha256sum /mnt/fill/keep');

    writeMetric('huge_pages_elastic_free_pages', {
      before: freeBefore,
      grown: freeGrown,
      woken: freeWoken,
      shrunk: freeShrunk,
    });

    expect(bootedMib).toBeGreaterThan(0);
    expect(grownPluggedMib).toBeGreaterThanOrEqual(512);
    expect(bootedCap).toMatchObject({ cgroup: `/imps/${imp.id}`, limitMib: 256 });
    expect(grownCap).toMatchObject({ cgroup: `/imps/${imp.id}`, limitMib: 768 });

    // the cgroup counts every page the VM holds, the ones its page handler copied in included
    expect(grownCap.chargedMib).toBeGreaterThanOrEqual(grownMib);
    expect(wokenCap).toMatchObject({ cgroup: `/imps/${imp.id}`, limitMib: 768 });
    expect(wokenCap.chargedMib).toBeGreaterThanOrEqual(wokenMib);
    expect(freeGrown).toBeLessThan(freeBefore);
    expect(wokenSum).toBe(filledSum);
    expect(wokenMib).toBeGreaterThan(0);
    expect(handlerPid).not.toBeNull();
    expect(freeShrunk).toBeGreaterThan(freeWoken);
    expect(sleptAgainSum).toBe(keptSum);
  },
);

// The pool of 512 pages is 1024 MiB. An imp of 256 MiB that may grow to 768 and one that may grow to
// 1024 never fit it at their maximums. The first grows until, beside the other's base, the pool is
// spent. An unplug takes back a whole step or nothing, so the one that shrinks holds two.
test.skipIf(!checkHostHasHugePagePool())(
  'it keeps two elastic imps awake past their maximums, refuses a grow of a spent pool, and grants it once the other shrinks',
  async () => {
    const ctx = await setupTest();

    const giver = `${ctx.prefix}giver`;
    const taker = `${ctx.prefix}taker`;
    const image = resolveImageName('e2e-tiny');

    const started = new Date();

    await runImp(
      'create',
      giver,
      '--image',
      image,
      '--memory',
      '256',
      '--max-memory',
      '768',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, giver));

    await waitForExec(giver);
    await holdImp(giver);

    // 420 MiB of random bytes is more than one step holds
    // rate: at most 30 MiB a second, which lets the guest grow ahead of the fill
    const giverSum = await runShellInImp(
      giver,
      'mkdir -p /mnt/fill && mount -t tmpfs -o size=500m tmpfs /mnt/fill && ' +
        'i=0; while [ $i -lt 14 ]; do dd if=/dev/urandom of=/mnt/fill/$i bs=1M count=30 2>/dev/null || exit 1; i=$((i+1)); sleep 1; done; ' +
        'head -c 1048576 /mnt/fill/9 > /mnt/fill/keep && sha256sum /mnt/fill/keep',
    );

    // the taker starts only once the giver has grown: a guest can go low before any fill, and a
    // taker that grew first left the giver no room for its fill, which the guest's OOM killer ended
    await waitFor(
      `${giver} to grow to 768 MiB`,
      async () => {
        const pluggedMib = await readPluggedMib(giver);

        expect(pluggedMib).toBeGreaterThanOrEqual(512);
      },
      { timeoutMs: 10_000 },
    );

    await runImp(
      'create',
      taker,
      '--image',
      image,
      '--memory',
      '256',
      '--max-memory',
      '1024',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, taker));

    await waitForExec(taker);
    await holdImp(taker);

    const awake = await Promise.all([requireImp(giver), requireImp(taker)]);
    const takerPoolMib = await readVmHugetlbMib(taker);

    // 130 MiB leaves a 256 MiB guest low, and fits it without the grow
    const takerSum = await runShellInImp(
      taker,
      'mkdir -p /mnt/fill && mount -t tmpfs -o size=200m tmpfs /mnt/fill && ' +
        'dd if=/dev/urandom of=/mnt/fill/sentinel bs=1M count=130 2>/dev/null && sha256sum /mnt/fill/sentinel',
    );

    await waitFor(`${taker} to be refused a grow`, async () => {
      const log = await readImpdLogSince(started);

      expect(log).toMatch(new RegExp(`imp=${taker} .*no room to grow it`, 'u'));
    });

    const refusedPluggedMib = await readPluggedMib(taker);

    const keptSums = await Promise.all([
      runShellInImp(giver, 'sha256sum /mnt/fill/keep'),
      runShellInImp(taker, 'sha256sum /mnt/fill/sentinel'),
    ]);

    await runShellInImp(giver, 'rm -f /mnt/fill/[0-9]*');

    await waitFor(
      `${taker} to get the grow that was refused`,
      async () => {
        const pluggedMib = await readPluggedMib(taker);

        expect(pluggedMib).toBeGreaterThan(0);
      },

      // the shrink delay, then the unplug, then the taker's backoff
      { timeoutMs: 40_000, intervalMs: 1000 },
    );

    const grownSums = await Promise.all([
      runShellInImp(giver, 'sha256sum /mnt/fill/keep'),
      runShellInImp(taker, 'sha256sum /mnt/fill/sentinel'),
    ]);

    expect(awake.map((imp) => imp.state)).toStrictEqual(['running', 'running']);
    expect(takerPoolMib).toBeGreaterThan(0);
    expect(refusedPluggedMib).toBe(0);
    expect(keptSums).toStrictEqual([giverSum, takerSum]);
    expect(grownSums).toStrictEqual([giverSum, takerSum]);
  },
);

// Two grown imps spend the pool of 1024 MiB. The first then loses the memory it woke from and takes a
// full snapshot, where its whole region would not fit beside the second. The second gets the marker
// of a snapshot that failed late.
test.skipIf(!checkHostHasHugePagePool())(
  'it sleeps grown imps that have spent the pool, on their first sleep, after a snapshot that failed and with no memory to build on',
  async () => {
    // a settle wait gives up by then, 5 s before Bun's own timeout, so it reports which imp's
    // count kept moving and its last readings
    const reportByMs = performance.now() + JOURNEY_TIMEOUT_MS - 5000;

    const ctx = await setupTest();

    const names = [`${ctx.prefix}full-a`, `${ctx.prefix}full-b`];

    const started = new Date();

    for (const name of names) {
      await runImp(
        'create',
        name,
        '--image',
        resolveImageName('e2e-tiny'),
        '--memory',
        '256',
        '--max-memory',
        '768',
        '--human',
      );

      registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));
    }

    await Promise.all(names.map((name) => waitForExec(name)));
    await Promise.all(names.map((name) => holdImp(name)));

    // rate: at most 30 MiB a second, which lets each guest grow ahead of its fill
    const filledSums = await Promise.all(
      names.map((name) =>
        runShellInImp(
          name,
          'mkdir -p /mnt/fill && mount -t tmpfs -o size=300m tmpfs /mnt/fill && ' +
            'i=0; while [ $i -lt 6 ]; do dd if=/dev/urandom of=/mnt/fill/$i bs=1M count=30 2>/dev/null || exit 1; i=$((i+1)); sleep 1; done; ' +
            'cat /mnt/fill/* | sha256sum',
        ),
      ),
    );

    const imps = await Promise.all(names.map((name) => requireImp(name)));
    const spentCaps = await Promise.all(imps.map((imp) => readPoolCap(imp)));

    for (const name of names) {
      await runImp('sleep', name, '--human');
    }

    // Admission reads the pool again, for about a second, while a woken guest faults its pages in,
    // so each wake waits for the last one's pages to stop moving and no wake here rests on that
    // second; the two wakes of the exec below rest on it.
    for (const name of names) {
      await runImp('wake', name, '--human');

      const settleMs = Math.max(0, reportByMs - performance.now());

      await waitForSteadyReading(`${name}'s pool pages`, () => readVmHugetlbMib(name), {
        timeoutMs: settleMs,
      });
    }

    const wokenCaps = await Promise.all(imps.map((imp) => readPoolCap(imp)));

    const [baseless, failed] = imps;

    const marked = await runInContainer([
      'sh',
      '-c',
      `artifact=$(readlink /proc/$(cat /var/lib/imp/imps/${failed?.id ?? ''}/run/uffd.pid)/fd/3 | sed -n 's|.*/artifacts/\\([^/]*\\)/.*|\\1|p') && ` +
        `[ -n "$artifact" ] && printf %s "$artifact" > /var/lib/imp/imps/${failed?.id ?? ''}/snapshot/mem.base-lost`,
    ]);

    const removed = await runInContainer([
      'sh',
      '-c',
      `rm "$(readlink /proc/$(cat /var/lib/imp/imps/${baseless?.id ?? ''}/run/uffd.pid)/fd/3)"`,
    ]);

    for (const name of names) {
      await runImp('sleep', name, '--human');
    }

    // An exec wakes a sleeping imp, and a guest that still faults pages in when the next wake is
    // admitted gets that wake refused, so each imp is read alone and put back to sleep before the
    // next one wakes.
    const keptSums: string[] = [];

    for (const name of names) {
      const keptSum = await runShellInImp(name, 'cat /mnt/fill/* | sha256sum');

      keptSums.push(keptSum);

      await runImp('sleep', name, '--human');
    }

    const log = await readImpdLogSince(started);

    const sleeps = log
      .split('\n')
      .filter((line) => line.includes('asleep in') && line.includes(`${ctx.prefix}full-`));

    expect(spentCaps.map((cap) => cap.limitMib)).toStrictEqual([512, 512]);
    expect(wokenCaps.map((cap) => cap.limitMib)).toStrictEqual([512, 512]);
    expect(keptSums).toStrictEqual(filledSums);

    expect({ marked: marked.exitCode, removed: removed.exitCode }).toStrictEqual({
      marked: 0,
      removed: 0,
    });

    // two sleeps each, then the sleeps after the reads
    expect(sleeps).toHaveLength(6);

    // of the four sleeps before the reads, only the second imp's after the snapshot broke copied
    // the memory it woke from
    expect(sleeps.slice(0, 4).filter((line) => line.includes('copyBase'))).toStrictEqual([
      expect.toInclude(`${ctx.prefix}full-b`),
    ]);
  },
);

// The kernel counts each page that the cap refuses. A refused page doesn't always kill the VM, so the
// test reads the count.
test.skipIf(!checkHostHasHugePagePool())(
  'it caps a guest at its charge as it grows to its maximum, and refuses it no page while it fills that memory',
  async () => {
    const ctx = await setupTest();

    const name = `${ctx.prefix}filled`;

    await runImp(
      'create',
      name,
      '--image',
      resolveImageName('e2e-tiny'),
      '--memory',
      '256',
      '--max-memory',
      '768',
      '--human',
    );

    registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

    await waitForExec(name);
    await holdImp(name);

    // 570 MiB fits only in the full 768 MiB, beside what the guest itself uses
    // rate: at most 30 MiB a second, which lets the guest grow ahead of the fill
    await runShellInImp(
      name,
      'mkdir -p /mnt/fill && mount -t tmpfs -o size=600m tmpfs /mnt/fill && ' +
        'i=0 && while [ $i -lt 19 ]; do [ $i -eq 0 ] || sleep 1; dd if=/dev/urandom of=/mnt/fill/$i bs=1M count=30 2>/dev/null || exit 1; i=$((i+1)); done',
    );

    const imp = await requireImp(name);
    const pluggedMib = await readPluggedMib(name);
    const cap = await readPoolCap(imp);

    const events = await runInContainer([
      'cat',
      `/sys/fs/cgroup/imps/${imp.id}/hugetlb.2MB.events`,
    ]);

    expect({ pluggedMib, cap, events: events.stdout.trim() }).toStrictEqual({
      pluggedMib: 512,
      cap: {
        cgroup: `/imps/${imp.id}`,
        limitMib: 768,
        chargedMib: expect.toBeWithin(570, 769),
      },
      events: 'max 0',
    });
  },
);
