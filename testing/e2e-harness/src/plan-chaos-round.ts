import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ImpClient } from '@impz/client';
import { waitForChangeEnd } from '@impz/client/internal';
import { match } from 'ts-pattern';
import {
  checkHealthReady,
  instance,
  readImpdPid,
  runChecked,
  runCommand,
  runDevScript,
  runInContainer,
} from './instance';
import type { DevInstance } from './instance';
import { listCheckpoints, listImps, tryImp } from './run-imp';
import { waitFor } from './wait-for';

type ChaosOp = 'sleep' | 'wake' | 'exec' | 'stop-start' | 'checkpoint' | 'checkpoint-delete';

export type ChaosFault = 'impd' | 'firecracker' | 'container';

export interface ChaosStep {
  readonly op: ChaosOp;
  readonly name: string;
}

export interface ChaosRound {
  readonly steps: readonly ChaosStep[];
  readonly fault: ChaosFault;

  readonly delayMs: number;
}

const MODULUS = 2_147_483_647;

export function createParkMiller(seed: number): () => number {
  let state = (seed % (MODULUS - 1)) + 1;

  return () => {
    state = (state * 48_271) % MODULUS;

    return state / MODULUS;
  };
}

export interface ChaosPart {
  readonly part: number;
  readonly seed: number;
  readonly rounds: number;
}

// A round that kills the container restarts every imp, so more than 3 rounds and the imps' creation
// can overrun a journey test's 60 s.
const ROUNDS_PER_PART = 3;

export function buildChaosParts(totalRounds: number, seed: number): readonly ChaosPart[] {
  return Array.from({ length: Math.ceil(totalRounds / ROUNDS_PER_PART) }, (_, index) => ({
    part: index + 1,
    seed: seed + index,
    rounds: Math.min(ROUNDS_PER_PART, totalRounds - index * ROUNDS_PER_PART),
  }));
}

export function pickOne<T>(random: () => number, items: readonly T[]): T {
  const item = items[Math.floor(random() * items.length)];

  if (item === undefined) {
    throw new RangeError('nothing to pick from');
  }

  return item;
}

export function planChaosRound(
  random: () => number,
  names: readonly string[],
  errored: ReadonlySet<string>,
): ChaosRound {
  const held: ChaosStep = {
    op: 'exec',
    name: pickOne(
      random,
      names.filter((name) => !errored.has(name)),
    ),
  };

  // A stop or sleep of the held exec's imp would end the exec before the fault.
  const rest = names.filter((name) => name !== held.name);

  const others = Array.from({ length: rest.length === 0 ? 0 : Math.floor(random() * 3) }, () => ({
    op: pickOne<ChaosOp>(random, [
      'sleep',
      'wake',
      'exec',
      'stop-start',
      'checkpoint',
      'checkpoint-delete',
    ]),
    name: pickOne(random, rest),
  }));

  const fault = pickOne<ChaosFault>(random, ['impd', 'impd', 'firecracker', 'container']);

  return { steps: [held, ...others], fault, delayMs: Math.floor(random() * 3000) };
}

export const CHAOS_EXEC_S = 4;

export function pickFaultVictim(
  random: () => number,
  names: readonly string[],
  idsByName: ReadonlyMap<string, string>,
  vms: ReadonlyMap<string, readonly number[]>,
): string | null {
  const running = names.filter((name) => vms.has(idsByName.get(name) ?? ''));

  return running.length === 0 ? null : pickOne(random, running);
}

export interface ImpVmRow {
  readonly id: string;
  readonly name: string;
  readonly state: string;
}

export function listImpVmCounts(
  rows: readonly ImpVmRow[],
  vms: ReadonlyMap<string, readonly number[]>,
): string[] {
  return rows.map((row) => `${row.name} ${row.state}: ${String(vms.get(row.id)?.length ?? 0)} VMs`);
}

// An imp in `error` keeps a VM when impd's adopt found one that outlived
// SIGKILL, with its pid on record.
export function listExpectedImpVmCounts(
  rows: readonly ImpVmRow[],
  vms: ReadonlyMap<string, readonly number[]>,
): string[] {
  return rows.map((row) => {
    const count = vms.get(row.id)?.length ?? 0;
    const owned = row.state === 'running' || (row.state === 'error' && count > 0) ? 1 : 0;

    return `${row.name} ${row.state}: ${String(owned)} VMs`;
  });
}

export function collectStrayVms(
  rows: readonly ImpVmRow[],
  vms: ReadonlyMap<string, readonly number[]>,
): string[] {
  const known = new Set(rows.map((row) => row.id));

  return [...vms.keys()].filter((id) => !known.has(id));
}

const SETTLED_STATES = new Set(['sleeping', 'stopped', 'error']);

// impd notices a killed Firecracker at its next look, so for a moment the row still says `running`.
export function collectUnsettledImps(
  rows: readonly ImpVmRow[],
  names: readonly string[],
  vms: ReadonlyMap<string, readonly number[]>,
): string[] {
  return names.filter((name) => {
    const row = rows.find((candidate) => candidate.name === name);

    if (row?.state === 'running') {
      return !vms.has(row.id);
    }

    return !SETTLED_STATES.has(row?.state ?? 'missing');
  });
}

export function findLostImps(round: Readonly<ChaosRound>, taken: readonly string[]): Set<string> {
  const cut = round.steps.filter(
    (step) => step.op === 'stop-start' || round.fault !== 'firecracker',
  );

  return new Set([...taken, ...cut.map((step) => step.name)]);
}

export function parseFirecrackerVms(stdout: string): Map<string, number[]> {
  const vms = new Map<string, number[]>();

  for (const line of stdout.split('\n')) {
    const found = /^(?<pid>\d+) .*\/imps\/(?<id>[^\/]+)\/run\/api\.sock/v.exec(line);
    const id = found?.groups?.['id'];

    if (id !== undefined) {
      vms.set(id, [...(vms.get(id) ?? []), Number(found?.groups?.['pid'])]);
    }
  }

  return vms;
}

export async function listContainerVms(): Promise<Map<string, number[]>> {
  const result = await runInContainer(['pgrep', '-a', 'firecracker']);

  return parseFirecrackerVms(result.stdout);
}

// A boot commits its imp row a few hundred milliseconds after its Firecracker starts, less than two
// container execs take, so the wait and the kill run in one loop inside the container.
const KILL_SCRIPT = `
while :; do
  pgrep -a firecracker > /tmp/chaos-vms
  while read -r pid rest; do
    case " $KNOWN " in
      *" $pid "*) ;;
      *) kill -9 "$IMPD" || exit 1; date +%s%3N; echo "$pid $rest"; exit 0 ;;
    esac
  done < /tmp/chaos-vms
done
`;

interface ImpdKill {
  // the Firecracker processes that the kill loop saw, by imp ID
  readonly vms: ReadonlyMap<string, readonly number[]>;

  // on the clock that dates impd's events
  readonly killedAtMs: number;
}

export async function runImpdKillOnNewVm(
  impdPid: string,
  known: ReadonlyMap<string, readonly number[]>,
): Promise<ImpdKill> {
  const knownPids = [...known.values()].flat().join(' ');

  const result = await runInContainer([
    'env',
    `KNOWN=${knownPids}`,
    `IMPD=${impdPid}`,
    'timeout',
    '40',
    'sh',
    '-c',
    KILL_SCRIPT,
  ]);

  if (result.exitCode !== 0) {
    throw new Error(
      `no new Firecracker started in 40 s, or impd was not there to kill: exit ${String(result.exitCode)}`,
    );
  }

  const [killedAt = ''] = result.stdout.split('\n');

  return { vms: parseFirecrackerVms(result.stdout), killedAtMs: Number(killedAt) };
}

export function readContainerProcesses(containerId: string): number[] {
  const pids: number[] = [];

  for (const entry of readdirSync('/proc').filter((name) => /^\d+$/v.test(name))) {
    try {
      if (readFileSync(`/proc/${entry}/cgroup`, 'utf8').includes(containerId)) {
        pids.push(Number(entry));
      }
    } catch {
      // gone, or not ours to read
    }
  }

  return pids;
}

export async function readLoopDevices(): Promise<string[]> {
  const result = await runCommand([
    'losetup',
    '-n',
    '-O',
    'NAME',
    '-j',
    join(instance.dataDir, 'imp.xfs'),
  ]);

  return result.stdout.split('\n').filter((line) => line.trim() !== '');
}

export async function readContainerId(): Promise<string> {
  const id = await runChecked(['docker', 'inspect', '-f', '{{.Id}}', instance.container]);

  return id.trim();
}

export async function waitForImpd(): Promise<void> {
  await waitFor(
    'impd to be ready',
    async () => {
      const isReady = await checkHealthReady();

      if (!isReady) {
        throw new Error('impd is not ready');
      }
    },
    { timeoutMs: 180_000 },
  );
}

export async function runChaosStep(
  step: Readonly<ChaosStep>,
  target: DevInstance = instance,
): Promise<void> {
  if (step.op === 'stop-start') {
    await tryImp(['stop', step.name, '--human'], { target });
    await tryImp(['start', step.name, '--human'], { target });

    return;
  }

  if (step.op === 'checkpoint-delete') {
    const [newest] = await listCheckpoints(step.name, target).catch(() => []);

    if (newest !== undefined) {
      await tryImp(['checkpoints', 'remove', step.name, newest.id, '--human'], { target });
    }

    return;
  }

  const args = match(step.op)
    .with('exec', () => ['exec', step.name, '--', 'sleep', String(CHAOS_EXEC_S)])
    .with('checkpoint', () => ['checkpoints', 'create', step.name])
    .with('sleep', 'wake', (op) => [op, step.name])
    .exhaustive();

  await tryImp(args, { target });
}

async function runContainerKill(containerId: string): Promise<void> {
  await runChecked(['docker', 'kill', instance.container]);

  await waitFor('the killed container to leave no process', () => {
    const left = readContainerProcesses(containerId);

    if (left.length > 0) {
      throw new Error(`pids ${left.join(', ')} left`);
    }
  });

  await waitFor(
    'its loop device to detach',
    async () => {
      const devices = await readLoopDevices();

      if (devices.length > 0) {
        throw new Error(`${devices.join(', ')} still attached`);
      }
    },
    { timeoutMs: 120_000 },
  );

  await runChecked(['docker', 'rm', '-f', instance.container]);
  await runDevScript('up');
}

export interface ChaosFaultResult {
  readonly taken: readonly string[];

  readonly killed: readonly string[];
}

async function runKillInContainer(pid: string): Promise<void> {
  const result = await runInContainer(['kill', '-9', pid]);

  if (result.exitCode !== 0) {
    throw new Error(`kill -9 ${pid} exited ${String(result.exitCode)}: ${result.stderr.trim()}`);
  }
}

export async function runChaosFault(
  fault: ChaosFault,
  names: readonly string[],
  idsByName: ReadonlyMap<string, string>,
  random: () => number,
): Promise<ChaosFaultResult> {
  if (fault === 'impd') {
    const pid = await readImpdPid();

    if (pid === null) {
      throw new Error('no impd to kill');
    }

    await runKillInContainer(pid);

    return { taken: [], killed: [pid] };
  }

  if (fault === 'firecracker') {
    const vms = await listContainerVms();

    const name = pickFaultVictim(random, names, idsByName, vms);

    if (name === null) {
      throw new Error('no Firecracker runs to kill');
    }

    const pids = (vms.get(idsByName.get(name) ?? '') ?? []).map(String);

    for (const pid of pids) {
      await runKillInContainer(pid);
    }

    return { taken: [name], killed: pids };
  }

  const containerId = await readContainerId();

  await runContainerKill(containerId);

  return { taken: names, killed: [containerId] };
}

export function readSettledImps(names: readonly string[]): Promise<readonly ImpVmRow[]> {
  return waitFor('every imp to settle', async () => {
    const rows = await listImps();
    const vms = await listContainerVms();

    const unsettled = collectUnsettledImps(rows, names, vms);

    if (unsettled.length > 0) {
      throw new Error(`${unsettled.join(', ')} not settled`);
    }

    return rows;
  });
}

// The checkpoints that an imp lists and that a fork cannot clone the disk of. A fork opens the
// checkpoint's disk as a restore does, and leaves the imp and its memory as they were.
export async function readLostCheckpoints(
  client: ImpClient,
  names: readonly string[],
): Promise<string[]> {
  const lost: string[] = [];

  for (const name of names) {
    const listed = await client.checkpoints.list({ name });

    for (const checkpoint of listed) {
      const probe = `${name}-probe`;

      try {
        const forked = await client.imps.fork({
          source: name,
          name: probe,
          checkpoint: checkpoint.id,
          waitSeconds: 25,
        });

        await waitForChangeEnd(client, forked);
      } catch {
        lost.push(`${name} ${checkpoint.id}`);
        continue;
      }

      const removed = await client.imps.remove({ name: probe, waitSeconds: 25 });

      await waitForChangeEnd(client, removed);
    }
  }

  return lost;
}
