import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, pick, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildDeathPoints } from '../platform/build-death-points';
import type { DeathPoints } from '../platform/build-death-points';
import { runSql } from '../platform/run-sql';
import { createMoveHosts } from './create-move-hosts';
import { seedMovableImp } from './seed-movable-imp';

type Side = 'source' | 'target';

export interface MoveTrialInput {
  readonly victim: Side;

  // the point that the victim dies at, counted from 1, and past the last one it never dies
  readonly stopAt: number;

  // the point of the restarted victim that it dies at in turn
  readonly stopAgainAt?: number;

  // runs on the victim's database between its death and its restart, to prove that a trial can fail
  readonly breakRecord?: (db: ImpDatabase) => Promise<void>;

  // how long the last tickets may take, which a trial that is broken on purpose cuts short
  readonly settleMs?: number;
}

export interface MoveTrial {
  // the point of the death, null when the move ended first
  readonly label: string | null;
  readonly secondLabel: string | null;

  // how many points the victim passed in its first life and in its second
  readonly points: readonly [number, number];

  // the host that has the imp at the end
  readonly at: Side | 'both' | 'neither';

  // each way that the end does not match one whole, usable imp
  readonly wrong: readonly string[];
}

// Moves an imp between two impds, kills one of them at one point, restarts it, waits until every
// ticket has ended, and compares both hosts with one whole, usable imp.
export async function runMoveTrial(input: Readonly<MoveTrialInput>): Promise<MoveTrial> {
  await using stack = new AsyncDisposableStack();

  const first = buildDeathPoints({ stopAt: input.stopAt, act: () => Promise.resolve(true) });

  const second = buildDeathPoints({
    stopAt: input.stopAgainAt ?? Number.MAX_SAFE_INTEGER,
    act: () => Promise.resolve(true),
  });

  const victim = await createVictim(stack, [first, second]);

  const link = createLink();
  const moves = { pickWaitMs: () => 5 };

  const hosts = await createMoveHosts(stack, {
    isThroughCore: true,
    hook: (request, forward) => link.send(() => forward(request)),
    receiverHook: (request, forward) => link.send(() => forward(request)),
    source: { boundaries: { moves }, ...(input.victim === 'source' && victim.options) },
    target: { boundaries: { moves }, ...(input.victim === 'target' && victim.options) },
  });

  const dying = hosts[input.victim];

  const seeded = await seedMovableImp(hosts.source);

  first.arm();

  const moving = toSettledResult(hosts.runMove('dev'));

  const waitForEnd = async (): Promise<void> => {
    const sent = await moving;

    // a refusal before the move began leaves no ticket to wait for
    invariant(sent.status === 'fulfilled' || first.labels.length > 0, 'the move never began');

    await waitForTickets(hosts);
  };

  const isFirstDead = await waitForDeathOr(first, input.stopAt, waitForEnd);

  const seen: string[] = [];

  if (isFirstDead) {
    link.cut();
    seen.push(...(await readTwice(hosts, 'at the first death')));

    await input.breakRecord?.(dying.db);

    if (input.stopAgainAt === undefined) {
      await dying.restartImpd();
    } else {
      second.arm();

      const again = async (): Promise<void> => {
        await dying.restartImpd();

        link.mend();

        await waitForTickets(hosts);
      };

      const isSecondDead = await waitForDeathOr(second, input.stopAgainAt, again);

      if (isSecondDead) {
        link.cut();
        seen.push(...(await readTwice(hosts, 'at the second death')));
      }

      // an impd that died as it started never closed its sockets, so the next one takes other ports
      const ports = claimFreePorts(3, { cleanup: 'manual' });

      stack.defer(ports.release);

      await dying.restartImpd(undefined, {
        env: {
          IMP_API_PORT: String(ports.take()),
          IMP_BROKER_PORT: String(ports.take()),
          IMP_EGRESS_DNS_PORT: String(ports.take()),
        },
      });
    }

    link.mend();
    seen.push(...(await readTwice(hosts, 'after the restart')));
  }

  const settled = await toSettledResult(waitForTickets(hosts, input.settleMs));
  const end = await readEnd(hosts, seeded);

  return {
    label: isFirstDead ? (first.labels[input.stopAt - 1] ?? null) : null,
    secondLabel:
      input.stopAgainAt === undefined ? null : (second.labels[input.stopAgainAt - 1] ?? null),
    points: [first.labels.length, second.labels.length],
    at: end.at,
    wrong: [
      ...seen,
      ...(settled.status === 'rejected'
        ? [
            `it never settled: ${String(settled.reason)}; ${hosts.source.logs.slice(-6).join(' | ')}`,
          ]
        : []),
      ...end.wrong,
    ],
  };
}

async function createVictim(
  stack: AsyncDisposableStack,
  points: readonly [DeathPoints, DeathPoints],
): Promise<{ readonly options: TestImpdOptions }> {
  const dataDir = await mkdtemp(join(tmpdir(), 'move-trial-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const starts = { count: 0 };

  return {
    options: {
      dataDir,
      createStorage: () => {
        starts.count += 1;

        const storage = createXfsBackend({
          dataDir,
          now: Date.now,
          run: runCommand,
          cloneFile: async (source, target) => {
            const copied = await runCommand(['cp', '--sparse=always', source, target]);

            invariant(copied.exitCode === 0, copied.stderr);
          },
        });

        const own = points[starts.count - 1];

        return own === undefined ? storage : wrapWrites(storage, own);
      },
      wrapDatabase: (db) => points[starts.count - 1]?.wrapDatabase(db) ?? db,
    },
  };
}

function wrapWrites(storage: StorageBackend, points: DeathPoints): StorageBackend {
  return {
    ...storage,
    writeArtifactTree: (...args) =>
      points.wrapCall('writeArtifactTree', () => storage.writeArtifactTree(...args)),
    renameArtifact: (...args) =>
      points.wrapCall('renameArtifact', () => storage.renameArtifact(...args)),
    removeArtifact: (...args) =>
      points.wrapCall('removeArtifact', () => storage.removeArtifact(...args)),
    createImpDisk: (...args) =>
      points.wrapCall('createImpDisk', () => storage.createImpDisk(...args)),
    removeImpDisk: (...args) =>
      points.wrapCall('removeImpDisk', () => storage.removeImpDisk(...args)),
  };
}

// The network between the hosts. While a host is down, each call either way fails at once.
function createLink() {
  const state = { down: Promise.withResolvers<never>(), isDown: false };

  ignoreRejection(state.down.promise, 'nobody may be calling when the host dies');

  return {
    send: (forward: () => Promise<Response>): Promise<Response> =>
      state.isDown
        ? Promise.reject(new Error('the host is down'))
        : Promise.race([forward(), state.down.promise]),
    cut: (): void => {
      state.isDown = true;

      state.down.reject(new Error('the host went down'));
    },
    mend: (): void => {
      state.isDown = false;
      state.down = Promise.withResolvers<never>();

      ignoreRejection(state.down.promise, 'nobody may be calling when the host dies');
    },
  };
}

const SETTLE_MS = 5000;

type Hosts = Awaited<ReturnType<typeof createMoveHosts>>;

async function waitForTickets(hosts: Hosts, settleMs = SETTLE_MS): Promise<void> {
  await waitFor(
    async () => {
      const open = await readOpenPhases(hosts);

      invariant(open.length === 0, `a ticket is still ${open.join(', ')}`);
    },
    { timeoutMs: settleMs },
  );
}

const TERMINAL = new Set(['removed', 'aborted', 'done', 'dropped']);

const PhasesSchema = z.array(z.object({ phase: z.string() }));

async function readOpenPhases(hosts: Hosts): Promise<string[]> {
  const sent = await runSql(hosts.source.db, 'SELECT phase FROM send_tickets');
  const received = await runSql(hosts.target.db, 'SELECT phase FROM receive_tickets');

  const phases = PhasesSchema.parse([...sent, ...received]).map((row) => row.phase);

  return phases.filter((phase) => !TERMINAL.has(phase));
}

// Whether the process died at the point before the work ended. Past the end, no point counts.
async function waitForDeathOr(
  points: DeathPoints,
  stopAt: number,
  work: () => Promise<void>,
): Promise<boolean> {
  const working = work();

  ignoreRejection(working, 'the work may stop with the process');

  await Promise.race([working, points.died]);

  points.disarm();

  if (points.labels.length < stopAt) {
    return false;
  }

  await points.died;

  return true;
}

// Reads the records while either host may be at work. The tickets come first, because the end of the
// last one is final. The target comes before the source, because a source never gets back an imp that
// the target may use.
async function readTwice(hosts: Hosts, when: string): Promise<string[]> {
  const open = await readOpenPhases(hosts);
  const target = await readUsable(hosts.target.db);
  const source = await readUsable(hosts.source.db);

  const count = target + source;

  if (count > 1) {
    return [`${when}, both hosts have a usable imp`];
  }

  return count === 0 && open.length === 0
    ? [`${when}, no host has a usable imp, and no ticket says why`]
    : [];
}

async function readUsable(db: ImpDatabase): Promise<number> {
  const rows = await runSql(
    db,
    `SELECT id FROM imps WHERE state IN ('running', 'stopped')
     AND id NOT IN (SELECT imp_id FROM imp_claims)`,
  );

  return rows.length;
}

interface TrialEnd {
  readonly at: MoveTrial['at'];
  readonly wrong: readonly string[];
}

// Uses the imp on each host as a client does
async function readEnd(
  hosts: Hosts,
  seeded: Awaited<ReturnType<typeof seedMovableImp>>,
): Promise<TrialEnd> {
  const source = await toSettledResult(hosts.source.client.imps.start({ name: 'dev' }));
  const target = await toSettledResult(hosts.target.client.imps.start({ name: 'dev' }));

  const isAtSource = source.status === 'fulfilled';
  const isAtTarget = target.status === 'fulfilled';

  if (isAtSource === isAtTarget) {
    const at = isAtSource ? 'both' : 'neither';

    return { at, wrong: [`the imp starts on ${at} of the hosts`] };
  }

  const at = isAtSource ? 'source' : 'target';
  const home = hosts[at];
  const away = hosts[isAtSource ? 'target' : 'source'];

  const imp = await home.client.imps.get({ name: 'dev' });
  const checkpoints = await home.client.checkpoints.list({ name: 'dev' });

  const disk = home.storage.resolveImpPaths(seeded.impId).disk;

  const before = await Bun.file(disk).slice(0, 1).text();

  await home.client.checkpoints.restore({ name: 'dev', checkpoint: 'v1' });

  const restored = await Bun.file(disk).slice(0, 1).text();

  const holders = "SELECT holder FROM artifact_holders WHERE holder LIKE 'set:moves/%'";

  const homeHolds = await runSql(home.db, holders);
  const awayHolds = await runSql(away.db, holders);
  const claims = await runSql(home.db, 'SELECT imp_id FROM imp_claims');
  const awayImps = await runSql(away.db, 'SELECT id FROM imps');

  const found = {
    imp: pick(imp, ['id', 'labels', 'vcpus', 'memoryMib', 'maxMemoryMib', 'cpu', 'httpPort']),
    checkpoints: checkpoints.map((each) => pick(each, ['id', 'label'])),
    disk: before,
    restored,
    isAwayDiskLeft: existsSync(away.storage.resolveImpPaths(seeded.impId).disk),
    leftovers: homeHolds.length + awayHolds.length + claims.length + awayImps.length,
  };

  const wanted = {
    imp: {
      id: seeded.impId,
      labels: { tier: 'green' },
      vcpus: 3,
      memoryMib: 768,
      maxMemoryMib: 1536,
      cpu: { limit: 1.5, weight: 250 },
      httpPort: 3456,
    },
    checkpoints: [{ id: seeded.checkpointId, label: 'v1' }],
    disk: 'B',
    restored: 'A',
    isAwayDiskLeft: false,
    leftovers: 0,
  };

  return {
    at,
    wrong: Bun.deepEquals(found, wanted) ? [] : [`the ${at} has ${JSON.stringify(found)}`],
  };
}
