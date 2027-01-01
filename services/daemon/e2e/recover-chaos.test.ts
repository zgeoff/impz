import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readImpdPid } from '@impz/e2e-harness/instance';
import type { MemoryProof } from '@impz/e2e-harness/memory-proof';
import { checkMemoryKept, startMemoryProof } from '@impz/e2e-harness/memory-proof';
import {
  buildChaosParts,
  collectStrayVms,
  createParkMiller,
  findLostImps,
  listContainerVms,
  listExpectedImpVmCounts,
  listImpVmCounts,
  planChaosRound,
  readContainerId,
  readContainerProcesses,
  readLoopDevices,
  readLostCheckpoints,
  readSettledImps,
  runChaosFault,
  runChaosStep,
  runImpdKillOnNewVm,
  waitForImpd,
} from '@impz/e2e-harness/plan-chaos-round';
import { buildSleepKeyScript } from '@impz/e2e-harness/read-sleep-memory-path';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  listImps,
  requireImp,
  runImp,
  runInImp,
  runShellInImp,
  startImp,
} from '@impz/e2e-harness/run-imp';
import { runImpdScript } from '@impz/e2e-harness/run-impd-script';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import invariant from 'tiny-invariant';

interface BootKill {
  // the imp whose Firecracker the kill loop saw
  readonly impID: string;

  // the Firecracker processes of the boot that ran when impd died
  readonly pids: readonly number[];

  // why the imp's row became `running`, once per commit
  readonly reasons: readonly string[];

  // those of them that impd had committed when it died
  readonly reasonsBefore: readonly string[];
  readonly vmsAfter: readonly number[];
  readonly settledState: string | undefined;
}

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  // Runs the impz command that starts the imp's VM, kills impd once its Firecracker runs, and reads
  // the imp and its VMs once the restarted impd has settled it. The event log holds every commit of
  // the imp's row, those before the kill included.
  const killImpdDuring = async (name: string, args: readonly string[]): Promise<BootKill> => {
    const snapshot = await client.events.snapshot();

    const start = snapshot.position;

    const impdPid = await readImpdPid();

    invariant(impdPid !== null, 'no impd runs');

    const known = await listContainerVms();

    const killing = runImpdKillOnNewVm(impdPid, known);

    const booting = await startImp(args);

    onTestFinished(() => {
      booting.kill();
    });

    const kill = await killing;

    const [id] = kill.vms.keys();

    invariant(id !== undefined, 'the kill reported no Firecracker');

    const started = { id, pids: kill.vms.get(id) ?? [] };

    // A Firecracker that the kill loop saw and that still runs after the kill ran at the kill. One
    // that exited before the kill drops out, and a process that a restarted impd launched has a pid
    // the loop never saw.
    const killed = await listContainerVms();

    const liveAtKill = (killed.get(started.id) ?? []).filter((pid) => started.pids.includes(pid));

    await waitForImpd();

    const settled = await readSettledImps([name]);
    const vms = await listContainerVms();

    const commits: { reason: string; isBeforeKill: boolean }[] = [];
    let cursor = { after: start.after, logID: start.logID };

    for (;;) {
      const page = await client.events.list({ ...cursor, limit: 500 });

      for (const event of page.events) {
        if (event.ev === 'ImpChanged' && event.imp.name === name && event.imp.state === 'running') {
          commits.push({
            reason: event.reason,
            isBeforeKill: event.at.getTime() <= kill.killedAtMs,
          });
        }
      }

      cursor = { after: page.after, logID: page.logID };

      if (!page.hasMore) {
        break;
      }
    }

    return {
      impID: started.id,
      pids: liveAtKill,
      reasons: commits.map((commit) => commit.reason),
      reasonsBefore: commits.filter((commit) => commit.isBeforeKill).map((commit) => commit.reason),
      vmsAfter: vms.get(started.id) ?? [],
      settledState: settled.find((row) => row.name === name)?.state,
    };
  };

  const killImpdDuringWake = async (name: string, rounds: number): Promise<BootKill> => {
    await runImp('sleep', name, '--human');

    const kill = await killImpdDuring(name, ['wake', name, '--human']);

    // A wake can commit in the gap between the poll that sees its Firecracker and the kill.
    return kill.reasonsBefore.length > 0 && rounds > 1
      ? killImpdDuringWake(name, rounds - 1)
      : kill;
  };

  return {
    prefix: getSuitePrefix('chaos'),
    stack,
    client,
    killImpdDuringBoot: (name: string): Promise<BootKill> => {
      registerRemoval(stack, config.keep, () => removeImpIfPresent(client, name));

      return killImpdDuring(name, [
        'create',
        name,
        '--image',
        resolveImageName('e2e-bare'),
        '--human',
      ]);
    },
    killImpdDuringWake: (name: string): Promise<BootKill> => killImpdDuringWake(name, 2),
  };
}

test.each(buildChaosParts(config.chaosRounds, config.chaosSeed))(
  'it keeps every imp valid, with its disk and the memory no kill could take, through seeded rounds of kills, and leaves no stray VM or loop device, in part $part',
  async (chaosPart) => {
    const ctx = await setupTest();

    const names = [
      `${ctx.prefix}${String(chaosPart.part)}a`,
      `${ctx.prefix}${String(chaosPart.part)}b`,
      `${ctx.prefix}${String(chaosPart.part)}c`,
    ];

    const random = createParkMiller(chaosPart.seed);

    const proofs = new Map<string, MemoryProof>();
    const markers = new Map<string, string>();

    console.log(
      `    chaos seed ${String(config.chaosSeed)}, part ${String(chaosPart.part)} seeded ${String(chaosPart.seed)} (E2E_CHAOS_SEED replays it)`,
    );

    for (const name of names) {
      await runImp(
        'create',
        name,
        '--image',
        resolveImageName('e2e-bare'),
        '--memory',
        '512',
        '--human',
      );

      registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

      await waitForExec(name);
      await runShellInImp(name, `echo '${name} 0' > /root/chaos-marker && sync`);

      markers.set(name, `${name} 0`);

      // Only the rounds' own operations sleep them.
      await holdImp(name);

      const proof = await startMemoryProof(name);

      proofs.set(name, proof);
    }

    const failed = new Set<string>();

    for (let round = 1; round <= chaosPart.rounds; round += 1) {
      const roundStartMs = Date.now();
      const live = names.filter((name) => !failed.has(name));

      for (const name of live) {
        const marker = `${name} ${String(chaosPart.seed)} ${String(round)}`;

        // Synced, so the last write before a kill survives it.
        await runShellInImp(name, `echo '${marker}' > /root/chaos-marker && sync`);

        markers.set(name, marker);
      }

      const rows = await listImps();

      const idsByName = new Map(rows.map((row) => [row.name, row.id]));

      const plan = planChaosRound(random, names, failed);
      const steps = plan.steps.map((step) => `${step.op} ${step.name}`).join(', ');

      console.log(
        `    round ${String(round)}: ${steps}; ${plan.fault} after ${String(plan.delayMs)}ms`,
      );

      let settledSteps = 0;

      const running = Promise.allSettled(
        plan.steps.map(async (step) => {
          await runChaosStep(step);

          settledSteps += 1;
        }),
      );

      // fault: the seeded offset of the round's fault
      await Bun.sleep(plan.delayMs);

      const inFlight = plan.steps.length - settledSteps;

      const fault = await runChaosFault(plan.fault, names, idsByName, random);
      const stepResults = await running;

      await waitForImpd();

      const lost = findLostImps(plan, fault.taken);

      const settled = await readSettledImps(names);

      // Every imp's row, so an imp that E2E_KEEP left from an earlier part owns its VM.
      const everyImp = await listImps();
      const vms = await listContainerVms();

      expect(stepResults.filter((result) => result.status === 'rejected')).toStrictEqual([]);
      expect(inFlight).toBeGreaterThan(0);
      expect(fault.killed).not.toBeEmpty();
      expect(listImpVmCounts(settled, vms)).toStrictEqual(listExpectedImpVmCounts(settled, vms));
      expect(collectStrayVms(everyImp, vms)).toStrictEqual([]);

      const errored = settled.filter((row) => row.state === 'error' && names.includes(row.name));

      for (const row of errored) {
        console.log(`    ${row.name}: error after round ${String(round)}; left out from here`);
        failed.add(row.name);
      }

      for (const name of names.filter((candidate) => !failed.has(candidate))) {
        const disk = await runInImp(name, 'cat', '/root/chaos-marker');

        const proof = proofs.get(name);

        invariant(proof);

        const isKept = await checkMemoryKept(proof);
        const lostCheckpoints = await readLostCheckpoints(ctx.client, [name]);

        expect(`${name}: ${disk}`).toBe(`${name}: ${markers.get(name) ?? ''}`);
        expect(lostCheckpoints).toStrictEqual([]);

        if (!isKept) {
          expect(`${name} ${lost.has(name) ? 'may lose' : 'keeps'} its memory`).toBe(
            `${name} may lose its memory`,
          );

          await holdImp(name);

          const fresh = await startMemoryProof(name);

          proofs.set(name, fresh);
        }
      }

      console.log(`    round ${String(round)} took ${String(Date.now() - roundStartMs)}ms`);
    }

    const devices = await readLoopDevices();
    const containerId = await readContainerId();
    const vms = await listContainerVms();
    const after = await listImps();

    const awake = after.filter((row) => row.state === 'running').length;
    const processes = readContainerProcesses(containerId);

    expect(devices.length).toBeLessThanOrEqual(1);
    expect([...vms.values()].flat()).toHaveLength(awake);
    expect(processes).not.toBeEmpty();
  },
);

test('it ends a wake that impd died in with one VM, the memory kept and no sleep tag', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}wake`;

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await runImp('create', name, '--image', resolveImageName('e2e-bare'), '--human');
  await waitForExec(name);

  // Only the test sleeps the imp.
  await holdImp(name);

  const proof = await startMemoryProof(name);
  const kill = await ctx.killImpdDuringWake(name);
  const imp = await requireImp(name);
  const sleepKey = await runImpdScript(buildSleepKeyScript(imp.id));
  const isMemoryKept = await checkMemoryKept(proof);

  expect({
    impID: kill.impID,
    isProcessSeen: kill.pids.length > 0,
    reasonsBefore: kill.reasonsBefore,
    isRecordedAfter: kill.reasons.length > kill.reasonsBefore.length,
    vmCount: kill.vmsAfter.length,
    settledState: kill.settledState,
    sleepKey: sleepKey.trim(),
    isMemoryKept,
  }).toStrictEqual({
    impID: imp.id,
    isProcessSeen: true,
    reasonsBefore: [],
    isRecordedAfter: true,
    vmCount: 1,
    settledState: 'running',
    sleepKey: '',
    isMemoryKept: true,
  });
});

test('it stops the VM of a create that impd died in, and boots the imp again in one new VM', async () => {
  const ctx = await setupTest();

  // A boot can commit in the gap between the poll that sees its Firecracker and the kill. The
  // restarted impd then adopts the VM of a boot that the log holds, and such a round is tried again.
  const first = await ctx.killImpdDuringBoot(`${ctx.prefix}boot1`);

  const isMissed = Bun.deepEquals(first.reasons, ['booted', 'adopted']);
  const kill = isMissed ? await ctx.killImpdDuringBoot(`${ctx.prefix}boot2`) : first;

  expect({
    isProcessSeen: kill.pids.length > 0,
    reasons: kill.reasons,
    survivors: kill.vmsAfter.filter((pid) => kill.pids.includes(pid)),
    vmCount: kill.vmsAfter.length,
    settledState: kill.settledState,
  }).toStrictEqual({
    isProcessSeen: true,
    reasons: ['booted'],
    survivors: [],
    vmCount: 1,
    settledState: 'running',
  });
});
