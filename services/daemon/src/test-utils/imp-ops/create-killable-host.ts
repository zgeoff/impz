import { once } from 'node:events';
import { copyFile, mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import type { TestImpd, TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { createStubBindMounts } from '@impz/testing/stand-in/vm/create-stub-bind-mounts';
import { ignoreRejection } from '@zgeoff/std';
import { claimFreePorts } from '@zgeoff/testing/process';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildKillPoints } from '../platform/build-kill-points';
import type { StopAt } from '../platform/build-kill-points';

export interface Deaths {
  // the point of the host's first life that it dies at, counted from 1 or picked by what it writes;
  // past the last one it never dies
  readonly stopAt: StopAt;

  // The point that the host dies at again, counted from its restart. When it ends its work first, it
  // dies then.
  readonly stopAgainAt?: number;
}

type KillPoints = ReturnType<typeof buildKillPoints>;

interface Lives {
  readonly host: Pick<TestImpd, 'restartImpd'>;

  // The work of the first life, and of each life after a death. Each gives what it found wrong.
  readonly begin: () => Promise<readonly string[]>;
  readonly goOn: () => Promise<readonly string[]>;

  // Reads what a life left that ended its work before its point, and gives what it found wrong. No
  // write here counts as a point.
  readonly onEnd: () => Promise<readonly string[]>;

  // reads the records that a death left, before impd starts again
  readonly onDeath: (count: number) => Promise<void>;
}

// A test impd that dies at one point or at two, and starts again each time. Each write to its
// database, each write to its disks and each call to its peer is a point.
export function createKillableHost(stack: Readonly<AsyncDisposableStack>, deaths: Deaths) {
  const first = buildKillPoints(deaths.stopAt);
  const second = buildKillPoints(deaths.stopAgainAt ?? (() => false));
  const lives = [first, second];

  // `answering` is the life whose impd listens, which is behind while the next one starts
  const starts = { count: 0, answering: 1 };
  const readLife = (): KillPoints | undefined => lives[starts.count - 1];

  // the life that made each bind mount
  const binds = new Map<string, KillPoints | undefined>();

  const runBinds = createStubBindMounts(runCommand);

  const restart = async (host: Lives['host']): Promise<void> => {
    // an impd that died as it started never closed its sockets, so the next takes other ports
    await (starts.count === 1
      ? host.restartImpd()
      : host.restartImpd(undefined, { env: claimPorts(stack) }));

    starts.answering = starts.count;
  };

  const options = {
    createStorage: (dataDir) => {
      starts.count += 1;

      const life = readLife();

      const storage = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: async (source, target) => {
          // a point with a part of the copy on the disk
          await life?.wrapCall('cloneFile', () => copyStart(source, target));

          await copyFile(source, target);
        },
      });

      return life === undefined ? storage : wrapWrites(storage, life);
    },
    wrapDatabase: (db) => readLife()?.wrapDatabase(db) ?? db,
    boundaries: {
      // A dead impd closes no view of a saved file. If this one did, it would take the folder away
      // while the next one closes what it finds there.
      runCommand: (argv, commandOptions) => {
        const [command, action] = argv;
        const target = argv.at(-1) ?? '';

        if (command === 'mount' && action === '--bind') {
          binds.set(target, readLife());
        }

        const isMount = command === 'mount' || command === 'umount';
        const life = isMount ? binds.get(target) : undefined;
        const run = () => runBinds(argv, commandOptions);

        return life === undefined ? run() : life.runCall(run);
      },
    },
  } satisfies TestImpdOptions;

  return {
    options,

    // a call that this host makes to its peer
    sendCall: (send: () => Promise<Response>): Promise<Response> => {
      const life = readLife();

      return life === undefined ? send() : life.wrapCall('fetch', send);
    },

    // A call that its peer makes to this host. A dead host answers none, and cuts what it was
    // sending.
    answerCall: async (respond: () => Promise<Response>): Promise<Response> => {
      const life = readLife();

      if (starts.answering !== starts.count) {
        throw new Error('the connection was refused');
      }

      if (life === undefined) {
        return respond();
      }

      const answering = respond();

      ignoreRejection(answering, 'a dead host fails its answers once it unwinds');

      const response = await Promise.race([answering, waitForCut(life)]);

      return cutAtDeath(response, life);
    },

    // Does the work in each life, and answers with what was wrong in each one that ended it
    runLives: async (work: Lives): Promise<readonly string[]> => {
      const born = await runUntilDeath(first, work.begin);

      if (born !== null) {
        return born;
      }

      await work.onDeath(1);

      const again = await runUntilDeath(second, async () => {
        await restart(work.host);

        return work.goOn();
      });

      if (again !== null && deaths.stopAgainAt === undefined) {
        return again;
      }

      const wrong = again === null ? [] : [...again, ...(await killAtEnd(second, work.onEnd))];

      await work.onDeath(2);

      await restart(work.host);

      wrong.push(...(await work.goOn()));

      return wrong;
    },

    // closes the files that a real death would have closed
    unwind: () => {
      first.unwind();
      second.unwind();
    },

    // the last point before each death, and null for a life that ended by itself
    readDeaths: () => [readDeath(first), readDeath(second)] as const,
  };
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

// Copies the first half of a file
async function copyStart(source: string, target: string): Promise<void> {
  const file = Bun.file(source);

  await Bun.write(target, file.slice(0, Math.ceil(file.size / 2)));
}

function wrapWrites(storage: StorageBackend, life: KillPoints): StorageBackend {
  // a death in a copy or a read that a write waits for leaves the write waiting, so it ends here too
  const wrapWrite = <T>(method: string, write: () => Promise<T>): Promise<T> =>
    life.wrapCall(method, (dead) => Promise.race([write(), waitForDeath(dead)]));

  return {
    ...storage,

    // what each view of a saved file starts with, so a dead impd begins no other
    openPart: (...args) => life.runCall(() => storage.openPart(...args)),
    openArtifactTree: (...args) =>
      wrapWrite('openArtifactTree', () => storage.openArtifactTree(...args)),
    writeArtifactTree: (...args) =>
      wrapWrite('writeArtifactTree', () => storage.writeArtifactTree(...args)),
    captureArtifactDisk: (...args) =>
      wrapWrite('captureArtifactDisk', () => storage.captureArtifactDisk(...args)),
    renameArtifact: (...args) => wrapWrite('renameArtifact', () => storage.renameArtifact(...args)),
    removeArtifact: (...args) => wrapWrite('removeArtifact', () => storage.removeArtifact(...args)),
    createImpDisk: (...args) => wrapWrite('createImpDisk', () => storage.createImpDisk(...args)),
    removeImpDisk: (...args) => wrapWrite('removeImpDisk', () => storage.removeImpDisk(...args)),
  };
}

async function waitForDeath(dead: AbortSignal): Promise<never> {
  if (!dead.aborted) {
    await once(dead, 'abort');
  }

  throw new Error('impd died in the middle of the write');
}

async function waitForCut(life: KillPoints): Promise<never> {
  await life.stopped;

  throw new Error('the connection was cut');
}

function cutAtDeath(response: Response, life: KillPoints): Response {
  const sent: ReadableStream<Uint8Array> | null = response.body;

  if (sent === null) {
    return response;
  }

  const reader = sent.getReader();
  const cut = waitForCut(life);

  ignoreRejection(cut, 'a host may die once its answer has gone');

  const body = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const next = await Promise.race([reader.read(), cut]);

      if (next.done) {
        controller.close();
      } else {
        controller.enqueue(next.value);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });

  return new Response(body, response);
}

// What the work found wrong, or null when impd died at its point first. Past the end, no point
// counts.
async function runUntilDeath(
  life: KillPoints,
  work: Lives['goOn'],
): Promise<readonly string[] | null> {
  life.arm();

  const working = work();

  ignoreRejection(working, 'the work of a killed impd fails once it unwinds');

  const done = await Promise.race([working, life.stopped.then(() => null)]);

  life.disarm();

  if (life.hasStopped()) {
    await waitForDeadHost(life);

    return null;
  }

  return done;
}

async function waitForDeadHost(life: KillPoints): Promise<void> {
  await life.stopped;
  await waitForFileSteps();
}

// A dead impd still runs the file steps between two calls that park, such as the few that make the
// folder of a view before its bind. Each round here writes to the same disk, where a slow write holds
// up both, so they have all run before the next impd looks at it.
async function waitForFileSteps(): Promise<void> {
  const prefix = join(tmpdir(), 'impd-death-');

  for (let round = 0; round < 25; round += 1) {
    const folder = await mkdtemp(prefix);

    await rmdir(folder);
  }
}

// Kills an impd that has ended its work. Its last point is the write that ended it, so this death
// leaves the records that one at the last point would.
async function killAtEnd(life: KillPoints, readHost: Lives['onEnd']): Promise<readonly string[]> {
  const wrong = await readHost();

  life.stop();

  await waitForDeadHost(life);

  return wrong;
}

function readDeath(life: KillPoints): string | null {
  const point = life.hasStopped() ? life.trace.at(-1) : undefined;

  if (point === undefined) {
    return null;
  }

  return `${point.moment} ${point.kind === 'driver' ? point.method : point.kind}`;
}
