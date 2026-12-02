import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import type { MemoryProof } from '@impz/e2e-harness/memory-proof';
import { checkMemoryKept, startMemoryProof } from '@impz/e2e-harness/memory-proof';
import {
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
  readSettledImps,
  runChaosFault,
  runChaosStep,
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
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import invariant from 'tiny-invariant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('chaos'), stack, client };
}

test('it keeps every imp valid, with its disk and the memory no kill could take, through seeded rounds of kills, and leaves no stray VM or loop device', async () => {
  const ctx = await setupTest();

  const names = [`${ctx.prefix}a`, `${ctx.prefix}b`, `${ctx.prefix}c`];
  const random = createParkMiller(config.chaosSeed);

  const proofs = new Map<string, MemoryProof>();
  const markers = new Map<string, string>();

  console.log(`    chaos seed ${String(config.chaosSeed)} (E2E_CHAOS_SEED replays it)`);

  for (const name of names) {
    await runImp('new', name, '--image', resolveImageName('e2e-bare'), '--memory', '512');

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

  for (let round = 1; round <= config.chaosRounds; round += 1) {
    const live = names.filter((name) => !failed.has(name));

    for (const name of live) {
      const marker = `${name} ${String(config.chaosSeed)} ${String(round)}`;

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

    await running;
    await waitForImpd();

    const lost = findLostImps(plan, fault.taken);

    const settled = await readSettledImps(names);
    const vms = await listContainerVms();

    expect(inFlight).toBeGreaterThan(0);
    expect(fault.killed).not.toBeEmpty();
    expect(listImpVmCounts(settled, vms)).toStrictEqual(listExpectedImpVmCounts(settled, vms));
    expect(collectStrayVms(settled, vms)).toStrictEqual([]);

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

      expect(`${name}: ${disk}`).toBe(`${name}: ${markers.get(name) ?? ''}`);

      if (!isKept) {
        expect(`${name} ${lost.has(name) ? 'may lose' : 'keeps'} its memory`).toBe(
          `${name} may lose its memory`,
        );

        await holdImp(name);

        const fresh = await startMemoryProof(name);

        proofs.set(name, fresh);
      }
    }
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
});

test('it stops the group of a boot that impd died in, after its Firecracker started and before the imp row committed', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}boot`;

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
  });

  const states: string[] = [];

  const events = await ctx.client.events.stream(undefined, { signal: controller.signal });

  void (async () => {
    try {
      for await (const event of events) {
        if (event.ev === 'ImpChanged' && event.imp.name === name) {
          states.push(event.imp.state);
        }
      }
    } catch {
      // the feed ends when impd dies
    }
  })();

  const booting = await startImp(['new', name, '--image', resolveImageName('e2e-bare')]);

  onTestFinished(() => {
    booting.kill();
  });

  const readStartedBoot = async (): Promise<{ id: string; pids: number[] }> => {
    const rows = await listImps();

    const row = rows.find((candidate) => candidate.name === name);

    const vms = await listContainerVms();

    const pids = vms.get(row?.id ?? '') ?? [];

    if (row === undefined || pids.length === 0) {
      throw new Error('no Firecracker of the imp runs yet');
    }

    return { id: row.id, pids };
  };

  const started = await waitFor('the boot to start its Firecracker', readStartedBoot, {
    intervalMs: 10,
    timeoutMs: 40_000,
  });

  const statesAtKill = [...states];

  await runChaosFault('impd', [name], new Map([[name, started.id]]), () => 0);
  await waitForImpd();

  const settled = await readSettledImps([name]);
  const vms = await listContainerVms();

  expect(started.pids).not.toBeEmpty();
  expect(statesAtKill).not.toContain('running');
  expect(vms.get(started.id) ?? []).toStrictEqual([]);
  expect(settled.find((row) => row.name === name)?.state).not.toBe('running');
});
