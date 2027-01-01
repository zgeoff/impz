import { Database } from 'bun:sqlite';
import { open } from 'node:fs/promises';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, isRecord, pick, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { openHostDatabase } from '../../impd/open-host-database';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { runSql } from '../platform/run-sql';
import { runWithStack } from '../platform/run-with-stack';
import { listGrants } from '../services/list-grants';
import { runArtifactRetention } from '../vm/run-artifact-retention';
import { captureHost } from './capture-host';
import { createHostCopy } from './create-host-copy';
import { createKillableHost } from './create-killable-host';
import type { Deaths } from './create-killable-host';
import { createMoveHosts, createUbuntuImage } from './create-move-hosts';
import type { MoveHosts, PeerHook } from './create-move-hosts';
import { NOTHING_LEFT, readMoveLeftovers } from './read-move-leftovers';
import type { CapturedHost } from './types';

type Side = 'source' | 'target';

export interface MoveTrialInput extends Deaths {
  // the host that dies
  readonly victim: Side;

  // How the imp is when the move begins. A running one is moved with `stop`.
  readonly state: 'stopped' | 'sleeping' | 'running';

  // the host whose operator gives the move up while the target brings the imp over
  readonly givenUpAt?: Side;

  // runs on the two databases between the first death and the restart, to prove that a trial can
  // fail
  readonly breakRecords?: (databases: Readonly<Record<Side, ImpDatabase>>) => Promise<void>;
}

interface MoveTrial {
  // the point of each death, and null when the move ended first
  readonly deaths: readonly [string | null, string | null];

  // the host that the tickets say should have the imp
  readonly endedAt: Side;

  // each way that the hosts didn't match one whole, usable imp
  readonly wrong: readonly string[];
}

const OpenIDsSchema = z.tuple([z.object({ id: z.string() })]);

// Moves an imp between two real impds, kills one of them at one point or at two, and starts it
// again each time. Once both tickets have ended, it uses the imp as a client does.
export function runMoveTrial(input: Readonly<MoveTrialInput>): Promise<MoveTrial> {
  return runWithStack(async (stack) => {
    const victim = createKillableHost(stack, input);
    const retries = { waitMs: 2 };
    const givers: { giveUp: (() => Promise<void>) | null } = { giveUp: null };
    const own = { boundaries: { moves: { pickWaitMs: () => retries.waitMs } } };

    const killable = {
      ...victim.options,
      boundaries: {
        ...victim.options.boundaries,
        moves: { ...own.boundaries.moves, ...victim.options.boundaries.moves },
      },
    };

    const isSource = input.victim === 'source';
    const sendCall: PeerHook = (request, forward) => victim.sendCall(() => forward(request));
    const answerCall: PeerHook = (request, forward) => victim.answerCall(() => forward(request));
    const capturedState = input.state === 'sleeping' ? 'sleeping' : 'stopped';

    const captured = await readCapturedMove(capturedState);

    const wanted = { imp: captured.imp, state: input.state };

    const hosts = await createMoveHosts(stack, {
      isShared: true,
      isTrusted: true,
      source: { ...(isSource ? killable : own), ...createHostCopy(stack, captured.source) },
      target: { ...(isSource ? own : killable), ...createHostCopy(stack, captured.target) },
      hook: isSource ? sendCall : answerCall,
      targetHook: async (request, forward) => {
        if (new URL(request.url).pathname === '/move/set/index') {
          await givers.giveUp?.();
        }

        return isSource ? answerCall(request, forward) : sendCall(request, forward);
      },
    });

    if (input.state === 'running') {
      await hosts.source.client.imps.start({ name: 'dev' });
    }

    if (input.givenUpAt !== undefined) {
      const giver = hosts[input.givenUpAt];

      givers.giveUp = async () => {
        givers.giveUp = null;

        // from the records, because a dead host never answers a client
        const rows = await runSql(hosts.target.db, 'SELECT id FROM receive_tickets');

        const [received] = OpenIDsSchema.parse(rows);
        const aborting = giver.client.moves.abort({ ticket: received.id });

        // a giver that dies in the middle never answers
        ignoreRejection(aborting, 'an abort fails when the move ended first');
      };
    }

    const waitForEnd = async (): Promise<readonly string[]> => {
      const ended = await toSettledResult(waitForNoOpenTicket(hosts));

      return ended.status === 'rejected'
        ? [
            String(ended.reason),
            ...hosts.source.logs.slice(-4).map((line) => `source: ${line}`),
            ...hosts.target.logs.slice(-4).map((line) => `target: ${line}`),
          ]
        : [];
    };

    const seen: string[] = [];

    const late = await victim.runLives({
      host: hosts[input.victim],
      begin: async () => {
        const sent = await toSettledResult(hosts.runMove('dev', input.state === 'running'));

        const isRefused = sent.status === 'rejected' && input.givenUpAt === undefined;

        const waited = await waitForEnd();

        return isRefused ? [`the move was refused: ${String(sent.reason)}`, ...waited] : waited;
      },
      goOn: waitForEnd,
      onEnd: () => readRest(hosts, wanted),
      onDeath: async (count) => {
        seen.push(...(await readClash(hosts, `at death ${String(count)}`)));

        if (count === 1) {
          await input.breakRecords?.({ source: hosts.source.db, target: hosts.target.db });
        }
      },
    });

    const deaths = victim.readDeaths();

    const endedAt = await readEndingHost(hosts);
    const end = await readEnd(hosts, endedAt, wanted);

    const wrong = [...seen, ...late, ...end];

    if (endedAt === 'source' && input.givenUpAt === undefined && deaths[0] === null) {
      wrong.push('the imp never left the source');
    }

    // the dead ones try no more
    retries.waitMs = 2 ** 31 - 1;

    victim.unwind();

    return { deaths, endedAt, wrong };
  });
}

type CapturedState = 'stopped' | 'sleeping';

interface CapturedMove extends Readonly<Record<Side, CapturedHost>> {
  // the ID of the imp
  readonly imp: string;
}

// Two hosts and their imp take longer to make than a move, so each process makes them once.
const CAPTURED = new Map<CapturedState, Promise<CapturedMove>>();

function readCapturedMove(state: CapturedState): Promise<CapturedMove> {
  const captured = CAPTURED.get(state) ?? captureMove(state);

  CAPTURED.set(state, captured);

  return captured;
}

function captureMove(state: CapturedState): Promise<CapturedMove> {
  return runWithStack(async (stack) => {
    const records = { source: new Database(':memory:'), target: new Database(':memory:') };

    const hosts = await createMoveHosts(stack, {
      isShared: true,
      isGrantsKept: true,
      source: { openDatabase: (now) => openHostDatabase(records.source, now) },
      target: { openDatabase: (now) => openHostDatabase(records.target, now) },
    });

    const imp = await seedMovingImp(hosts, state);

    return {
      imp,
      source: captureHost(hosts.source.dataDir, records.source),
      target: captureHost(hosts.target.dataDir, records.target),
    };
  });
}

// An imp with two checkpoints, a grant and settings of its own, whose disk says what it holds
async function seedMovingImp(hosts: MoveHosts, state: CapturedState): Promise<string> {
  const source = hosts.source;

  for (const host of [source, hosts.target]) {
    await host.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_fixture' });
  }

  await createUbuntuImage(source);

  const imp = await createReadyImp(source.client, {
    name: 'dev',
    image: 'ubuntu',
    labels: { tier: 'green' },
    vcpus: 3,
  });

  await source.client.imps.stop({ name: 'dev' });
  await source.client.grants.add({ name: 'dev', secret: 'gh' });

  const disk = source.storage.resolveImpPaths(imp.id).disk;

  await writeLetter(disk, 'A');

  await source.client.checkpoints.create({ name: 'dev', label: 'v1' });

  await writeLetter(disk, 'B');

  await source.client.checkpoints.create({ name: 'dev', label: 'v2' });

  await writeLetter(disk, 'C');

  if (state === 'sleeping') {
    await source.client.imps.start({ name: 'dev' });
    await source.client.imps.sleep({ name: 'dev' });
  }

  return imp.id;
}

async function writeLetter(disk: string, letter: string): Promise<void> {
  const file = await open(disk, 'r+');

  try {
    await file.write(letter, 0);
  } finally {
    await file.close();
  }
}

async function waitForNoOpenTicket(hosts: MoveHosts): Promise<void> {
  await waitFor(
    async () => {
      const working = await readWorkingTickets(hosts);

      invariant(working.length === 0, `the tickets still are ${JSON.stringify(working)}`);
    },
    { timeoutMs: 4000 },
  );
}

const OpenTicketsSchema = z.array(z.object({ side: z.string(), phase: z.string() }));

// Reads each ticket that its host still works on, with the ones that a client already takes for
// ended
async function readWorkingTickets(hosts: MoveHosts): Promise<z.infer<typeof OpenTicketsSchema>> {
  const sending = await runSql(
    hosts.source.db,
    `SELECT 'source' AS side, phase FROM send_tickets WHERE phase NOT IN ('removed', 'aborted')`,
  );

  const receiving = await runSql(
    hosts.target.db,
    `SELECT 'target' AS side, phase FROM receive_tickets WHERE phase NOT IN ('done', 'dropped')`,
  );

  return OpenTicketsSchema.parse([...sending, ...receiving]);
}

interface Wanted {
  readonly imp: string;

  // the state of the imp when the move began
  readonly state: MoveTrialInput['state'];
}

// Reads what both hosts hold once the tickets have ended, and changes nothing, because a second
// death may follow
async function readRest(hosts: MoveHosts, wanted: Wanted): Promise<string[]> {
  const endedAt = await readEndingHost(hosts);

  const host = hosts[endedAt];
  const other = hosts[endedAt === 'source' ? 'target' : 'source'];

  // an imp that runs is stopped to move, unless its move ended before it began
  const moved = wanted.state === 'running' ? 'stopped' : wanted.state;
  const states: readonly string[] = endedAt === 'source' ? [wanted.state, moved] : [moved];

  const found = await toSettledResult(host.client.imps.get({ name: 'dev' }));

  if (found.status === 'rejected') {
    if (isRecord(found.reason) && found.reason['code'] === 'NOT_FOUND') {
      const source = await readImpById(hosts.source.db, wanted.imp);
      const target = await readImpById(hosts.target.db, wanted.imp);

      if (source === undefined && target === undefined) {
        return ['neither host has the imp'];
      }
    }

    return [`the ${endedAt} lost the imp: ${String(found.reason)}`];
  }

  const imp = found.value;

  const letter = await readLetter(host, imp.id);
  const checkpoints = await host.client.checkpoints.list({ name: 'dev' });
  const grants = await listGrants(host, 'dev');
  const others = await other.client.imps.list();
  const left = await readMoveLeftovers(host);
  const leftAtOther = await readMoveLeftovers(other);

  const rest = {
    imp: pick(imp, ['id', 'labels', 'vcpus']),
    hasState: states.includes(imp.state),
    grants: grants.map((grant) => grant.secret),
    checkpoints: checkpoints.map((checkpoint) => String(checkpoint.label)).toSorted(),
    letter,
    others: others.length,
    left,
    leftAtOther,
  };

  const whole = {
    imp: { id: wanted.imp, labels: { tier: 'green' }, vcpus: 3 },
    hasState: true,
    grants: ['gh'],
    checkpoints: ['v1', 'v2'],
    letter: 'C',
    others: 0,
    left: NOTHING_LEFT,
    leftAtOther: NOTHING_LEFT,
  };

  return Bun.deepEquals(rest, whole)
    ? []
    : [`the ${endedAt} has the imp ${imp.state}, with ${JSON.stringify(rest)}`];
}

async function readEndingHost(hosts: MoveHosts): Promise<Side> {
  const rows = await runSql(hosts.source.db, `SELECT id FROM send_tickets WHERE phase = 'removed'`);

  return rows.length > 0 ? 'target' : 'source';
}

function readLetter(host: TestImpd, imp: string): Promise<string> {
  return Bun.file(host.storage.resolveImpPaths(imp).disk).slice(0, 1).text();
}

// Reads the records at a death. Two hosts may never both have a usable imp, and when neither has
// one, a ticket must still bring it.
async function readClash(hosts: MoveHosts, when: string): Promise<string[]> {
  const isAtSource = await readUsable(hosts.source);
  const isAtTarget = await readUsable(hosts.target);

  if (isAtSource && isAtTarget) {
    return [`${when}, both hosts have a usable imp`];
  }

  const working = await readWorkingTickets(hosts);

  return isAtSource || isAtTarget || working.length > 0
    ? []
    : [`${when}, no host has the imp, and no ticket brings it`];
}

async function readUsable(host: TestImpd): Promise<boolean> {
  const rows = await runSql(
    host.db,
    `SELECT id FROM imps WHERE state IN ('running', 'stopped', 'sleeping') AND claim_key IS NULL`,
  );

  return rows.length > 0;
}

// Uses the imp as a client of the host that has it does
async function readEnd(hosts: MoveHosts, endedAt: Side, wanted: Wanted): Promise<string[]> {
  // what nothing holds goes as it does on a host, and must take its files with it
  await runArtifactRetention(hosts.source);
  await runArtifactRetention(hosts.target);

  const wrong = await readRest(hosts, wanted);

  if (wrong.length > 0) {
    return wrong;
  }

  const host = hosts[endedAt];
  const loads = host.fake.loads.length;

  const started = await toSettledResult(host.client.imps.start({ name: 'dev' }));

  if (started.status === 'rejected') {
    return [`the ${endedAt} does not start the imp: ${String(started.reason)}`];
  }

  const isWokenFromMemory = host.fake.loads.length > loads;

  await host.client.imps.stop({ name: 'dev', force: true });
  await host.client.checkpoints.restore({ name: 'dev', checkpoint: 'v1' });

  const end = { isWokenFromMemory, restored: await readLetter(host, wanted.imp) };
  const whole = { isWokenFromMemory: wanted.state === 'sleeping', restored: 'A' };

  return Bun.deepEquals(end, whole)
    ? []
    : [`the ${endedAt} uses the imp, with ${JSON.stringify(end)}`];
}
