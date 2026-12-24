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
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  listImps,
  runImp,
  runInImp,
  runShellInImp,
  startImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import invariant from 'tiny-invariant';

interface BootKill {
  readonly pids: readonly number[];
  readonly states: readonly string[];
  readonly vmsAfter: readonly number[];
  readonly settledState: string | undefined;
}

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  // Boots an imp and kills impd once its Firecracker runs. What the imp's row did is read from the
  // event log after the restart, which holds every commit, so a late event cannot hide one.
  const killImpdDuringBoot = async (name: string): Promise<BootKill> => {
    registerRemoval(stack, config.keep, () => removeImpIfPresent(client, name));

    const start = await client.events.list({});
    const impdPid = await readImpdPid();

    invariant(impdPid !== null, 'no impd runs');

    const known = await listContainerVms();

    const killing = runImpdKillOnNewVm(impdPid, known);

    const booting = await startImp([
      'create',
      name,
      '--image',
      resolveImageName('e2e-bare'),
      '--human',
    ]);

    onTestFinished(() => {
      booting.kill();
    });

    const newVms = await killing;

    const [id] = newVms.keys();

    invariant(id !== undefined, 'the kill reported no Firecracker');

    const started = { id, pids: newVms.get(id) ?? [] };

    // A Firecracker that the kill loop saw and that still runs after the kill ran at the kill. One
    // that exited before the kill drops out, and a process that a restarted impd launched has a pid
    // the loop never saw.
    const killed = await listContainerVms();

    const liveAtKill = (killed.get(started.id) ?? []).filter((pid) => started.pids.includes(pid));

    await waitForImpd();

    const settled = await readSettledImps([name]);
    const vms = await listContainerVms();

    const states: string[] = [];
    let cursor = { after: start.after, logId: start.logId };

    for (;;) {
      const page = await client.events.list({ ...cursor, limit: 500 });

      for (const event of page.events) {
        if (event.ev === 'ImpChanged' && event.imp.name === name) {
          states.push(event.imp.state);
        }
      }

      cursor = { after: page.after, logId: page.logId };

      if (!page.hasMore) {
        break;
      }
    }

    return {
      pids: liveAtKill,
      states,
      vmsAfter: vms.get(started.id) ?? [],
      settledState: settled.find((row) => row.name === name)?.state,
    };
  };

  return { prefix: getSuitePrefix('chaos'), stack, client, killImpdDuringBoot };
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

test('it stops the group of a boot that impd died in, after its Firecracker started and before the imp row committed', async () => {
  const ctx = await setupTest();

  // A boot can commit in the gap between the poll that sees its Firecracker and the kill. The event
  // log shows whether it did, and such a round is tried again.
  const first = await ctx.killImpdDuringBoot(`${ctx.prefix}boot1`);

  const isMissed = first.states.includes('running');
  const kill = isMissed ? await ctx.killImpdDuringBoot(`${ctx.prefix}boot2`) : first;

  expect({
    isProcessSeen: kill.pids.length > 0,
    states: kill.states.filter((state) => state === 'running'),
    vmsAfter: kill.vmsAfter,
    isRunningAfter: kill.settledState === 'running',
  }).toStrictEqual({ isProcessSeen: true, states: [], vmsAfter: [], isRunningAfter: false });
});
