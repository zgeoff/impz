import { once } from 'node:events';
import { copyFile } from 'node:fs/promises';
import { readOpenOperations } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, pick, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { SnapshotIdentity } from '../../vm/sleep/snapshot-meta';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildKillPoints } from '../platform/build-kill-points';
import { runSql } from '../platform/run-sql';
import { runWithStack } from '../platform/run-with-stack';
import { listGrants } from '../secrets/list-grants';
import { buildStubCpuCgroups } from '../vm/build-stub-cpu-cgroups';
import {
  STUB_SOURCE_PEER,
  STUB_SOURCE_URL,
  STUB_TARGET_URL,
  createStubMoveSource,
} from './create-stub-move-source';
import type { StubMoveSource } from './create-stub-move-source';

export interface ArrivalTrialInput {
  // the point of the target's first life that it dies at, counted from 1; past the last one it
  // never dies
  readonly stopAt: number;

  // the point that the target dies at again, counted from its restart
  readonly stopAgainAt?: number;

  // whether the imp comes asleep, with its memory and a system drive that the target lacks
  readonly isAsleep?: boolean;

  // the source gives the move up while the target brings the imp over
  readonly isGivenUp?: boolean;

  // runs on the target's database between its first death and its restart, to prove that a trial
  // can fail
  readonly breakRecord?: (db: ImpDatabase) => Promise<void>;

  // how long the ticket may take to end, which a trial that is broken on purpose cuts short
  readonly settleMs?: number;
}

export interface ArrivalTrial {
  // the point of each death, and null when the move ended first
  readonly deaths: readonly [string | null, string | null];

  // how many points the impd that started after the first death passed
  readonly pointsAfterDeath: number;

  // each way that the hosts didn't match one whole, usable imp
  readonly wrong: readonly string[];
}

// a drive that the target doesn't have, so it comes with the imp
const SYSTEM_DRIVE = 'the system drive of another release';

// Offers an imp to an impd, kills that impd at one point or at two, and starts it again each time.
// Once the ticket has ended, it uses the imp as a client does.
export function runArrivalTrial(input: Readonly<ArrivalTrialInput>): Promise<ArrivalTrial> {
  return runWithStack(async (stack) => {
    const first = buildKillPoints(input.stopAt);
    const second = buildKillPoints(input.stopAgainAt ?? (() => false));
    const back: { source: StubMoveSource | null } = { source: null };
    const retries = { waitMs: 2 };

    const target = await startTarget(stack, [first, second], {
      pickWaitMs: () => retries.waitMs,
      fetch: (request) => {
        invariant(back.source);

        return back.source.respond(request);
      },
    });

    const source = await createStubMoveSource(stack, {
      grants: ['gh'],
      isGivenUp: input.isGivenUp === true,
      memory: input.isAsleep === true ? buildMemoryIdentity(target.readIdentity()) : null,
      systemDrive: SYSTEM_DRIVE,
    });

    back.source = source;

    await target.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_fixture' });

    await target.client.hosts.trust({
      name: 'source',
      key: source.key,
      url: STUB_SOURCE_URL,
      isGrantsKept: true,
    });

    const move = { target, source, opened: { isHeard: false } };
    const seen: string[] = [];

    // a source sends its call until the target answers it
    const finish = async (): Promise<readonly string[]> => {
      await sendOpen(move);

      const ended = await toSettledResult(waitForEnd(move, input.settleMs));

      return ended.status === 'rejected' ? [String(ended.reason), ...target.logs.slice(-6)] : [];
    };

    let late = await runUntilDeath(first, finish);

    if (late === null) {
      seen.push(...(await readClash(move, 'at the first death')));

      await input.breakRecord?.(target.db);

      late = await runUntilDeath(second, async () => {
        await target.restartImpd();

        return finish();
      });
    }

    if (late === null) {
      seen.push(...(await readClash(move, 'at the second death')));

      // an impd that died as it started never closed its sockets, so the next takes other ports
      await target.restartImpd(undefined, { env: claimPorts(stack) });

      late = await finish();
    }

    const wrong = [...seen, ...late, ...(await readEnd(move, input))];

    // Closes the files that a real death would have closed. The dead ones then try no more.
    retries.waitMs = 2 ** 31 - 1;

    first.unwind();
    second.unwind();

    return {
      deaths: [readDeath(first), readDeath(second)],
      pointsAfterDeath: second.trace.length,
      wrong,
    };
  });
}

type KillPoints = ReturnType<typeof buildKillPoints>;

function startTarget(
  stack: Readonly<AsyncDisposableStack>,
  lives: readonly KillPoints[],
  moves: Readonly<{ pickWaitMs: () => number; fetch: (request: Request) => Promise<Response> }>,
): Promise<TestImpd> {
  const starts = { count: 0 };
  const readLife = (): KillPoints | undefined => lives[starts.count - 1];

  return startTestImpd(stack, {
    env: {
      IMP_PEER_URL: STUB_TARGET_URL,

      // a host whose guests can wake on the memory of another
      IMP_JAILER: 'true',
      IMP_GUEST_NETNS: 'true',
    },
    cgroups: buildStubCpuCgroups().cgroups,
    boundaries: {
      moves: {
        ...moves,

        // the source decides before the target hears its answer, and either may be the last
        fetch: (request) => {
          const life = readLife();
          const send = () => moves.fetch(request);

          return life === undefined ? send() : life.wrapCall('fetch', send);
        },
      },
    },
    createStorage: (dataDir) => {
      starts.count += 1;

      const storage = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: copyFile,
      });

      const life = readLife();

      return life === undefined ? storage : wrapWrites(storage, life);
    },
    wrapDatabase: (db) => readLife()?.wrapDatabase(db) ?? db,
  });
}

function wrapWrites(storage: StorageBackend, life: KillPoints): StorageBackend {
  return {
    ...storage,
    openArtifactTree: (...args) =>
      life.wrapCall('openArtifactTree', () => storage.openArtifactTree(...args)),

    // a death in a read that this write waits for leaves the write waiting, so it ends here too
    writeArtifactTree: (...args) =>
      life.wrapCall('writeArtifactTree', (dead) =>
        Promise.race([storage.writeArtifactTree(...args), waitForDeath(dead)]),
      ),
    renameArtifact: (...args) =>
      life.wrapCall('renameArtifact', () => storage.renameArtifact(...args)),
    removeArtifact: (...args) =>
      life.wrapCall('removeArtifact', () => storage.removeArtifact(...args)),
    createImpDisk: (...args) =>
      life.wrapCall('createImpDisk', () => storage.createImpDisk(...args)),
    removeImpDisk: (...args) =>
      life.wrapCall('removeImpDisk', () => storage.removeImpDisk(...args)),
  };
}

async function waitForDeath(dead: AbortSignal): Promise<never> {
  if (!dead.aborted) {
    await once(dead, 'abort');
  }

  throw new Error('impd died in the middle of the write');
}

function buildMemoryIdentity(identity: HostIdentity): SnapshotIdentity {
  const { systemDrivePath: _path, ...rest } = identity;

  return {
    ...rest,
    systemDrive: new Bun.CryptoHasher('sha256').update(SYSTEM_DRIVE).digest('hex'),
  };
}

interface Move {
  readonly target: TestImpd;
  readonly source: StubMoveSource;
  readonly opened: { isHeard: boolean };
}

async function sendOpen(move: Move): Promise<void> {
  if (move.opened.isHeard) {
    return;
  }

  const response = await move.target.moves.respond(move.source.buildOpen(), STUB_SOURCE_PEER);
  const answer: unknown = await response.json();

  invariant(response.ok, `the target refused the move: ${JSON.stringify(answer)}`);

  move.opened.isHeard = true;
}

async function waitForEnd(move: Move, timeoutMs = 4000): Promise<void> {
  await waitFor(
    async () => {
      const ticket = await readTicket(move);

      const hasEnded = ticket?.phase === 'done' || ticket?.phase === 'dropped';

      invariant(hasEnded, `the ticket is still ${JSON.stringify(ticket)}`);
    },
    { timeoutMs },
  );
}

const TicketRowsSchema = z.array(z.object({ phase: z.string(), why: z.string().nullable() }));

async function readTicket(move: Move): Promise<{ phase: string; why: string | null } | undefined> {
  const rows = await runSql(move.target.db, 'SELECT phase, why FROM receive_tickets');

  return TicketRowsSchema.parse(rows)[0];
}

// What the work answers, or null when impd died at its point first. Past the end, no point counts.
async function runUntilDeath<T>(life: KillPoints, work: () => Promise<T>): Promise<T | null> {
  life.arm();

  const working = work();

  ignoreRejection(working, 'the work of a killed impd fails once it unwinds');

  const answer = await Promise.race([working, life.stopped.then(() => null)]);

  life.disarm();

  if (life.hasStopped()) {
    await life.stopped;

    return null;
  }

  return answer;
}

// Reads the records at a death. The source has its imp until it hands it over, and from then on the
// target must have it, or a ticket that brings it.
async function readClash(move: Move, when: string): Promise<string[]> {
  const usable = await runSql(
    move.target.db,
    `SELECT id FROM imps WHERE state IN ('running', 'stopped', 'sleeping') AND claim_key IS NULL`,
  );

  const ticket = await readTicket(move);

  const phase = move.source.state.phase;
  const isHandedOver = phase === 'moved' || phase === 'removed';

  if (usable.length > 0) {
    return isHandedOver ? [] : [`${when}, both hosts have a usable imp`];
  }

  return isHandedOver && ticket?.phase !== 'asking'
    ? [`${when}, no host has the imp, and the ticket is ${JSON.stringify(ticket)}`]
    : [];
}

function claimPorts(stack: Readonly<AsyncDisposableStack>): Record<string, string> {
  const ports = claimFreePorts(3, { cleanup: 'manual' });

  stack.defer(ports.release);

  return {
    IMP_API_PORT: String(ports.take()),
    IMP_BROKER_PORT: String(ports.take()),
    IMP_EGRESS_DNS_PORT: String(ports.take()),
  };
}

const NOTHING_LEFT = { holds: 0, claims: 0, operations: 0, arrivals: 0 };

// Uses the imp as a client of the target does
async function readEnd(
  move: Move,
  input: Pick<ArrivalTrialInput, 'isAsleep' | 'isGivenUp'>,
): Promise<string[]> {
  const target = move.target;
  const source = move.source;

  const found = await toSettledResult(target.client.imps.get({ name: 'dev' }));

  if (input.isGivenUp === true) {
    // impd's own pass over files that nothing holds
    await target.impd.files.sweep({ isDryRun: false, removesUnknown: false, onlyTracked: true });

    const files = await runSql(target.db, 'SELECT id FROM artifacts');

    const end = {
      hasImp: found.status === 'fulfilled',
      phase: source.state.phase,
      ...(await readLeftovers(target)),
      files: files.length,
    };

    const wanted = { hasImp: false, phase: 'aborted', ...NOTHING_LEFT, files: 0 };

    return Bun.deepEquals(end, wanted) ? [] : [`the target has ${JSON.stringify(end)}`];
  }

  if (found.status === 'rejected') {
    return [`the target lost the imp: ${String(found.reason)}`];
  }

  const imp = found.value;
  const disk = target.storage.resolveImpPaths(imp.id).disk;
  const readLetter = () => Bun.file(disk).slice(0, 1).text();

  const arrived = await readLetter();
  const checkpoints = await target.client.checkpoints.list({ name: 'dev' });
  const grants = await listGrants(target, 'dev');

  const loads = target.fake.loads.length;

  await target.client.imps.start({ name: 'dev' });

  const isWokenFromMemory = target.fake.loads.length > loads;

  await target.client.imps.stop({ name: 'dev', force: true });
  await target.client.checkpoints.restore({ name: 'dev', checkpoint: 'v1' });

  const end = {
    imp: pick(imp, ['id', 'state', 'labels', 'vcpus', 'memoryMib', 'maxMemoryMib', 'httpPort']),
    phase: source.state.phase,
    grants: grants.map((grant) => grant.secret),
    checkpoints: checkpoints.map((checkpoint) => String(checkpoint.label)).toSorted(),
    arrived,
    isWokenFromMemory,
    restored: await readLetter(),
    ...(await readLeftovers(target)),
  };

  const wanted = {
    imp: {
      id: source.impID,
      state: input.isAsleep === true ? 'sleeping' : 'stopped',
      labels: { tier: 'green' },
      vcpus: 3,
      memoryMib: 768,
      maxMemoryMib: 1536,
      httpPort: 3456,
    },
    phase: 'removed',
    grants: ['gh'],
    checkpoints: ['v1', 'v2'],
    arrived: 'C',
    isWokenFromMemory: input.isAsleep === true,
    restored: 'A',
    ...NOTHING_LEFT,
  };

  return Bun.deepEquals(end, wanted) ? [] : [`the target has ${JSON.stringify(end)}`];
}

async function readLeftovers(target: TestImpd): Promise<typeof NOTHING_LEFT> {
  const holds = await runSql(
    target.db,
    "SELECT holder FROM artifact_holders WHERE holder LIKE 'set:ticket/%'",
  );

  const claims = await runSql(target.db, 'SELECT id FROM imps WHERE claim_key IS NOT NULL');
  const operations = await readOpenOperations(target.db);
  const arrivals = await runSql(target.db, 'SELECT id FROM artifact_arrivals');

  return {
    holds: holds.length,
    claims: claims.length,
    operations: operations.length,
    arrivals: arrivals.length,
  };
}

function readDeath(life: KillPoints): string | null {
  const point = life.hasStopped() ? life.trace.at(-1) : undefined;

  if (point === undefined) {
    return null;
  }

  return `${point.moment} ${point.kind === 'driver' ? point.method : point.kind}`;
}
