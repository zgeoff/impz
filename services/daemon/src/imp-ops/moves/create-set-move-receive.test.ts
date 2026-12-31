import { expect, onTestFinished, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { ImpSchema, MoveOpenReplySchema, MoveOpenSchema } from '@impz/api';
import type { Grant } from '@impz/api';
import { LegacyImpSchema } from '@impz/api/legacy';
import { readOpenOperations, readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeGitHub } from '@zgeoff/testing/github';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { parseCopy } from '../../core/definition/parse-copy';
import { listCheckpoints } from '../../features/checkpoints/checkpoint-record';
import { checkpointsCopyPart } from '../../features/checkpoints/checkpoints-copy-part';
import { MOVE_HEADER_ANNOTATION } from '../../features/moves/move-header';
import { parseSetHeader } from '../../features/moves/parse-set-header';
import { ARTIFACT_FETCH_KIND } from '../../features/moves/sets/constants';
import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import { SET_READ_PATHS } from '../../features/moves/sets/set-read-paths';
import { toSha256Digest } from '../../features/moves/sets/to-sha256-digest';
import { createImage } from '../../platform/db/create-image';
import { listColdBoots } from '../../platform/db/list-cold-boots';
import { readImpById, readImpByName } from '../../platform/db/list-imps';
import { listTakenSlots } from '../../platform/db/list-taken-slots';
import {
  readTrustedIssuer,
  removeTrustedIssuer,
  writeTrustedIssuer,
} from '../../platform/db/list-trusted-issuers';
import type { ImpDatabase } from '../../platform/db/open-database';
import { CREATE_KIND } from '../../platform/db/operations/constants';
import { readGuestLink } from '../../platform/db/read-guest-link';
import { listMoveTickets, updateMoveTicket } from '../../platform/db/read-move-ticket';
import { readLatestSendTicket } from '../../platform/db/read-send-ticket';
import { removeFinishedSendTickets } from '../../platform/db/remove-finished-send-tickets';
import { readCopiedGrants } from '../../services/secrets-and-grants/grants/read-copied-grants';
import { listGrantedRules } from '../../services/secrets-and-grants/storage/list-granted-rules';
import {
  createUbuntuImage,
  createZfsUbuntuImage,
  setupMoveHosts,
} from '../../test-utils/imp-ops/create-move-hosts';
import type { FetchHook } from '../../test-utils/imp-ops/create-move-hosts';
import { requireOneMoveOwner } from '../../test-utils/imp-ops/require-one-move-owner';
import released from '../../test-utils/imps/released-copies.json' with { type: 'json' };
import { buildKillerChain } from '../../test-utils/platform/build-killer-chain';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildTransactionFailure } from '../../test-utils/platform/build-transaction-failure';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImpExposure } from '../../test-utils/platform/seed-imp-exposure';
import { seedImpMoveTicket } from '../../test-utils/platform/seed-imp-move-ticket';
import { seedServicePort } from '../../test-utils/platform/seed-service-port';
import { listGrants } from '../../test-utils/secrets/list-grants';
import { revokeGrant } from '../../test-utils/secrets/revoke-grant';
import { seedGrant } from '../../test-utils/secrets/seed-grant';
import { seedUncheckedGrant } from '../../test-utils/secrets/seed-unchecked-grant';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubZfsStorage } from '../../test-utils/vm/build-stub-zfs-storage';
import { listUnheldFiles } from '../../test-utils/vm/list-unheld-files';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { buildSystemDrivePath, buildSystemDrivesDir } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { MOVE_RECEIVE_KIND } from './move-receive-progress';
import { MOVE_START_KIND } from './move-start-kind';

type CallHook = (call: string, forward: () => Promise<Response>) => Promise<Response>;

type OperationKiller = ReturnType<typeof buildOperationKiller>;

// `calls` names each call that the receiver makes to the sender, in order: a read of the set, as
// `index` or `blob`, or the name of one of the sender's routes. A test may set `onCall` to change
// what a call meets.
async function setupTest(
  options: Readonly<{
    source?: TestImpdOptions;
    target?: TestImpdOptions;
    isShared?: boolean;

    // whether the target trusts the source with `--grants`
    isGrantsKept?: boolean;

    // each kills the sender's impd in turn, as the killer of the next impd that starts
    killers?: readonly OperationKiller[];

    // sees each call that the sender makes to the receiver, in place of the test's open hook
    hook?: FetchHook;
  }> = {},
) {
  const calls: string[] = [];

  const behaviour: { onCall: CallHook | null; onOpen: CallHook | null } = {
    onCall: null,
    onOpen: null,
  };

  const github = createFakeGitHub();

  network.use(...github.handlers);

  const killers = options.killers ?? [];
  const chain = buildKillerChain(killers);

  // how many times the sender has restarted, which picks the killer that a call is lost to
  const sender = { generation: 0 };

  const hosts = await setupMoveHosts({
    source: {
      ...options.source,
      ...(killers.length > 0 && { wrapDatabase: chain.wrap }),
      env: { ...options.source?.env, IMP_MOVE_SETS: 'true' },
    },
    target: { ...options.target, env: { ...options.target?.env, IMP_MOVE_SETS: 'true' } },
    ...(options.isShared !== undefined && { isShared: options.isShared }),
    ...(options.isGrantsKept !== undefined && { isGrantsKept: options.isGrantsKept }),
    moveTimeoutMs: 30_000,
    hook:
      options.hook ??
      ((request, forward) =>
        behaviour.onOpen === null
          ? forward()
          : behaviour.onOpen(new URL(request.url).pathname, () => forward())),
    receiverHook: (request, forward) => {
      const path = new URL(request.url).pathname;

      const call = path.startsWith(SET_READ_PATHS.blobPrefix)
        ? 'blob'
        : path.replace('/move/send/', '').replace(SET_READ_PATHS.index, 'index');

      calls.push(call);

      // a call that the sender's death cuts ends with an error, as a dropped connection ends it
      const forwardUntilDeath = (): Promise<Response> => {
        const killer = killers[sender.generation];
        const answer = forward(request);

        if (killer === undefined) {
          return answer;
        }

        const dies = async (): Promise<never> => {
          await killer.stopped;

          throw new Error('the sender stopped');
        };

        return Promise.race([answer, dies()]);
      };

      return behaviour.onCall === null
        ? forwardUntilDeath()
        : behaviour.onCall(call, forwardUntilDeath);
    },
  });

  return {
    ...hosts,
    github,
    calls,
    setOnCall: (hook: CallHook) => {
      behaviour.onCall = hook;
    },
    setOnOpen: (hook: CallHook) => {
      behaviour.onOpen = hook;
    },

    // changes the ticket that the receiver opens, as soon as it has opened it
    updateOpenedTicket: (fields: Parameters<typeof updateMoveTicket>[2]) => {
      behaviour.onOpen = async (path, forward) => {
        const response = await forward();

        if (path === '/move/open') {
          const body: unknown = await response.clone().json();

          const [ticketId = ''] = MoveOpenReplySchema.parse(body).ticket.split('.');

          await updateMoveTicket(hosts.target.db, ticketId, fields);
        }

        return response;
      };
    },

    // The receiver's call of that name is answered, and the answer never arrives, once each. The
    // nth blob read is `blob:<n>`, counting from 0.
    dropRepliesOnce: (...dropped: readonly string[]) => {
      const pending = new Set(dropped);

      const blobReads = { count: 0 };

      behaviour.onCall = async (call, forward) => {
        const response = await forward();

        const named = call === 'blob' ? `blob:${blobReads.count++}` : call;

        if (pending.delete(named)) {
          throw new Error('the reply was lost');
        }

        return response;
      };
    },
    restartSender: async () => {
      await hosts.source.restartImpd();

      sender.generation += 1;
    },
    sendMove: (name: string) =>
      Promise.allSettled([hosts.sourceApp.client.moves.send({ name, to: hosts.targetIssuer })]),
    requireOneOwner: (name: string) => requireOneMoveOwner(hosts.source, hosts.target, name),

    // the end of a move: one host owns the imp, and neither host stores a file that nobody holds
    requireSettled: async (name: string) => {
      await waitFor(async () => {
        const source = await readOpenOperations(hosts.source.db);
        const target = await readOpenOperations(hosts.target.db);

        expect([...source, ...target].map((operation) => operation.kind)).toStrictEqual([]);
      });

      // with every operation ended, this also refuses a hold whose ticket is gone
      await requireOneMoveOwner(hosts.source, hosts.target, name);

      const unheld = {
        source: await listUnheldFiles(hosts.source),
        target: await listUnheldFiles(hosts.target),
      };

      expect(unheld).toStrictEqual({ source: [], target: [] });
    },
    readOutcomes: () => runSql(hosts.source.db, 'SELECT outcome FROM move_send_outcomes'),
    readSendTicket: (impId: string) => readLatestSendTicket(hosts.source.db, impId),

    // the sender has no imp, the target runs it, and the receiver has finished with its ticket
    waitForCommitted: (impId: string) =>
      waitFor(
        async () => {
          const onSource = await readImpById(hosts.source.db, impId);
          const onTarget = await readImpById(hosts.target.db, impId);
          const tickets = await listMoveTickets(hosts.target.db);

          expect({ source: onSource, target: onTarget?.moveState, tickets }).toStrictEqual({
            source: undefined,
            target: null,
            tickets: [],
          });
        },
        { timeoutMs: 15_000 },
      ),

    // the sender runs the imp, and the target has nothing of it
    waitForAborted: (impId: string) =>
      waitFor(
        async () => {
          const onSource = await readImpById(hosts.source.db, impId);
          const onTarget = await readImpById(hosts.target.db, impId);
          const tickets = await listMoveTickets(hosts.target.db);

          expect({ source: onSource?.moveState, target: onTarget, tickets }).toStrictEqual({
            source: null,
            target: undefined,
            tickets: [],
          });
        },
        { timeoutMs: 15_000 },
      ),

    // hangs the first call of that name, as one cut by a crash, and resolves when it did
    parkFirst: (parkedCall: string) => {
      const parked = Promise.withResolvers<undefined>();
      const state = { isParked: false };

      behaviour.onCall = (call, forward) => {
        if (call === parkedCall && !state.isParked) {
          state.isParked = true;

          parked.resolve(undefined);

          return new Promise<Response>(() => {});
        }

        return forward();
      };

      return parked.promise;
    },

    // hangs the first call of that name until the test drops it, which ends the call with an error
    holdFirst: (heldCall: string) => {
      const entered = Promise.withResolvers<undefined>();
      const dropped = Promise.withResolvers<Response>();
      const state = { isHeld: false };

      behaviour.onCall = (call, forward) => {
        if (call === heldCall && !state.isHeld) {
          state.isHeld = true;

          entered.resolve(undefined);

          return dropped.promise;
        }

        return forward();
      };

      return {
        entered: entered.promise,
        drop: (error: Error) => {
          dropped.reject(error);
        },
      };
    },

    // an imp that the sender holds asleep with its memory
    createSleeping: async (name: string) => {
      const image = await hosts.source.images.resolveImage('ubuntu');
      const created = await hosts.source.imps.createImp({ name, image, diskMib: 1 });

      await hosts.sourceApp.client.imps.sleep({ name });

      return created;
    },

    // an imp that the sender holds stopped, with the images of both hosts in place
    createStopped: async (name: string, diskMib = 1) => {
      const image = await hosts.source.images.resolveImage('ubuntu');
      const created = await hosts.source.imps.createImp({ name, image, diskMib });

      await hosts.sourceApp.client.imps.stop({ name });

      return created;
    },
    stockImages: async () => {
      await createUbuntuImage(hosts.source);
      await createUbuntuImage(hosts.target);
    },

    // each checkpoint of the imp on that host, oldest first, with the hash of its disk
    readCheckpointDisks: async (host: 'source' | 'target', impId: string) => {
      const impd = hosts[host];

      const checkpoints = await listCheckpoints(impd.db, impId);

      return Promise.all(
        checkpoints.toReversed().map(async (checkpoint) => {
          const path = await impd.storage.openPart(checkpoint.storageKey, 'disk');

          return {
            label: checkpoint.label,
            createdAt: checkpoint.createdAt,
            diskBytes: checkpoint.diskBytes,
            sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
          };
        }),
      );
    },
    readSenderCalls: () => calls.filter((call) => call !== 'index' && call !== 'blob'),
    countFetchHolds: async () => {
      const held = await hosts.target.db
        .selectFrom('artifact_holders')
        .select('artifact_id')
        .where('holder', 'like', 'set:move-receive/%')
        .execute();

      return held.length;
    },
  };
}

test('it logs the fetch of the set with the imp and its ticket before it reads the first blob', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const atFirstBlob: { lines: readonly string[] | null } = { lines: null };

  ctx.setOnCall((call, forward) => {
    if (call === 'blob' && atFirstBlob.lines === null) {
      atFirstBlob.lines = [...logs];
    }

    return forward();
  });

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  const ticket = await ctx.readSendTicket(created.id);

  expect(atFirstBlob.lines).toSatisfyAny(
    (line: string) =>
      line.includes('dev') && line.includes(`fetching set move/${String(ticket?.id)}`),
  );
});

test('it moves a stopped imp over a set to a trusted host', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const image = await ctx.source.images.resolveImage('ubuntu');

  const created = await ctx.source.imps.createImp({
    name: 'dev',
    image,
    diskMib: 1,
  });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const sent = await ctx.sourceApp.client.moves.send({
    name: 'dev',
    to: ctx.targetIssuer,
  });

  const moved = await ctx.targetApp.client.imps.get({ name: 'dev' });
  const left = await readImpByName(ctx.source.db, 'dev');
  const tickets = await listMoveTickets(ctx.target.db);

  expect(sent).toStrictEqual({
    ticketId: expect.any(String),
    phase: 'committed',
  });

  expect(moved).toMatchObject({ id: created.id, state: 'stopped' });
  expect(left).toBeUndefined();
  expect(tickets).toStrictEqual([]);
});

test('it finishes a move over a set when the sender drops the connection of its first blob read', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const dropped = { count: 0 };

  ctx.setOnCall((call, forward) => {
    if (call === 'blob' && dropped.count === 0) {
      dropped.count += 1;

      throw Object.assign(new TypeError('ECONNRESET: The socket connection was closed'), {
        code: 'ECONNRESET',
      });
    }

    return forward();
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await ctx.targetApp.client.imps.get({ name: 'dev' });
  const tickets = await listMoveTickets(ctx.target.db);

  expect({ phase: sent.phase, movedID: moved.id, dropped: dropped.count, tickets }).toStrictEqual({
    phase: 'committed',
    movedID: created.id,
    dropped: 1,
    tickets: [],
  });
});

test('it finishes a move over a set when the sender drops the connection of its index read after the claim', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const dropped = { count: 0 };

  ctx.setOnCall(async (call, forward) => {
    const [ticket] = call === 'index' ? await listMoveTickets(ctx.target.db) : [];

    if (typeof ticket?.stream_used_at === 'number' && dropped.count === 0) {
      dropped.count += 1;

      throw Object.assign(new TypeError('ECONNRESET: The socket connection was closed'), {
        code: 'ECONNRESET',
      });
    }

    return forward();
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await ctx.targetApp.client.imps.get({ name: 'dev' });

  expect({ phase: sent.phase, movedID: moved.id, dropped: dropped.count }).toStrictEqual({
    phase: 'committed',
    movedID: created.id,
    dropped: 1,
  });
});

test('it gives up a move over a set when the sender drops its blob reads past its first-read deadline', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const clock = { isPastDeadline: false };

  ctx.setOnCall((call, forward) => {
    if (call !== 'blob') {
      return forward();
    }

    if (!clock.isPastDeadline) {
      clock.isPastDeadline = true;

      ctx.source.advance(30 * 60 * 1000 + 1);
      ctx.target.advance(30 * 60 * 1000 + 1);
    }

    throw Object.assign(new TypeError('ECONNRESET: The socket connection was closed'), {
      code: 'ECONNRESET',
    });
  });

  await expect(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ).rejects.toThrow();

  const kept = await readImpById(ctx.source.db, created.id);
  const targetImp = await readImpByName(ctx.target.db, 'dev');

  expect({ moveState: kept?.moveState, targetImp }).toStrictEqual({
    moveState: null,
    targetImp: undefined,
  });
});

test('it carries the owner, project and labels of a running imp over a set, and runs it on the target only', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await createReadyImp(ctx.sourceApp.client, {
    name: 'dev',
    image: 'ubuntu',
    project: 'forge',
    labels: { team: 'blue' },
  });

  const before = await ctx.sourceApp.client.imps.get({ name: 'forge/dev' });
  const sent = await ctx.sourceApp.client.moves.send({ name: 'forge/dev', to: ctx.targetIssuer });
  const moved = await ctx.targetApp.client.imps.get({ name: 'forge/dev' });
  const left = await readImpById(ctx.source.db, created.id);

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });

  const partFields = Object.fromEntries(
    Object.entries(before).filter(
      ([key]) => Object.hasOwn(ImpSchema.shape, key) && !Object.hasOwn(LegacyImpSchema.shape, key),
    ),
  );

  expect(moved).toStrictEqual({
    ...partFields,
    id: created.id,
    name: 'dev',
    project: 'forge',
    labels: { team: 'blue' },
    owner: before.owner,
    image: 'ubuntu',
    kind: 'user',
    state: 'stopped',
    vcpus: before.vcpus,
    memoryMib: before.memoryMib,
    diskMib: 1,
    cpu: { limit: null, weight: 100 },
    ip: '10.66.0.2',
    slot: 0,
    port: 40_000,
    httpPort: 8080,
    url: 'http://dev--forge.imp.localhost:7080',
    canExec: true,
    resources: { awakeMs: 0, wakeCount: 0 },
    sessions: 0,
    createdAt: expect.any(Date),
    lastActiveAt: expect.any(Date),
  });

  expect(left).toBeUndefined();
});

test('it moves an imp to a host that lacks its image, which records the image by name and digest and holds no image artifact', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const moved = await readImpById(ctx.target.db, created.id);

  expect({
    imageName: moved?.imageName,
    imageDigest: moved?.imageDigest,
    imageArtifactId: moved?.imageArtifactId,
  }).toStrictEqual({
    imageName: 'ubuntu',
    imageDigest: 'sha256:ubuntu',
    imageArtifactId: null,
  });
});

test('it keeps the image name that an imp came with, and holds the image of its digest that the host has by another name', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const image = await createImage(ctx.target.db, {
    name: 'base',
    ref: 'base:latest',
    digest: 'sha256:ubuntu',
    sizeBytes: 6,
  });

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const moved = await readImpById(ctx.target.db, created.id);

  expect({
    imageName: moved?.imageName,
    imageDigest: moved?.imageDigest,
    imageArtifactId: moved?.imageArtifactId,
  }).toStrictEqual({
    imageName: 'ubuntu',
    imageDigest: 'sha256:ubuntu',
    imageArtifactId: image.id,
  });
});

test('it transfers the digest as the image name of an older imp even when the image still has a reference', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.createStopped('clay');

  // Only rows from before the image-name migration can lack a name.
  await runSql(ctx.source.db, 'UPDATE imps SET image_name = NULL WHERE id = ?', [created.id]);

  await ctx.sourceApp.client.moves.send({ name: 'clay', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const moved = await readImpById(ctx.target.db, created.id);

  expect({
    name: moved?.imageName,
    digest: moved?.imageDigest,
    artifact: moved?.imageArtifactId,
  }).toStrictEqual({
    name: 'sha256:ubuntu',
    digest: 'sha256:ubuntu',
    artifact: null,
  });
});

test('it transfers an older imp without an image name or image artifact', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.createStopped('clay');

  // Only rows from before the image-name migration can lack a name.
  await runSql(
    ctx.source.db,
    'UPDATE imps SET image_name = NULL, image_artifact_id = NULL WHERE id = ?',
    [created.id],
  );

  await ctx.sourceApp.client.moves.send({ name: 'clay', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const moved = await readImpById(ctx.target.db, created.id);

  expect({
    name: moved?.imageName,
    digest: moved?.imageDigest,
    artifact: moved?.imageArtifactId,
  }).toStrictEqual({
    name: 'sha256:ubuntu',
    digest: 'sha256:ubuntu',
    artifact: null,
  });
});

test('it moves an imp that landed without its image on to another host, which names the image by its name and digest', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);
  await ctx.targetApp.client.moves.send({ name: 'dev', to: ctx.sourceIssuer });

  await waitFor(async () => {
    const back = await readImpById(ctx.source.db, created.id);

    expect(back?.moveState).toBeNull();
  });

  const back = await readImpById(ctx.source.db, created.id);

  expect({ imageName: back?.imageName, imageDigest: back?.imageDigest }).toStrictEqual({
    imageName: 'ubuntu',
    imageDigest: 'sha256:ubuntu',
  });
});

test('it refuses a set whose header names another imp than its ticket, aborts it, and leaves the imp on the sender', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ctx.updateOpenedTicket({ name: 'renamed' });

  await expect(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ).rejects.toThrow();

  const targetImp = await readImpByName(ctx.target.db, 'dev');
  const kept = await readImpById(ctx.source.db, created.id);
  const tickets = await listMoveTickets(ctx.target.db);

  expect({ moveState: kept?.moveState, targetImp, tickets }).toStrictEqual({
    moveState: null,
    targetImp: undefined,
    tickets: [],
  });
});

test('it refuses a move over a set when the sender has the setting off', async () => {
  const ctx = await setupMoveHosts({ source: { env: { IMP_MOVE_SETS: 'false' } } });

  await createUbuntuImage(ctx.source);

  const image = await ctx.source.images.resolveImage('ubuntu');

  await ctx.source.imps.createImp({ name: 'dev', image, diskMib: 1 });

  const refused = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await expect(refused).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
});

test('it reports moveSets in the features of a host that has the setting on', async () => {
  const ctx = await setupTest();
  const info = await ctx.sourceApp.client.system.info();

  expect(info.features?.moveSets).toBe(true);
});

test('it sends abort for a header it refuses while it still holds the fetched copy, then drops the copy', async () => {
  const ctx = await setupTest();

  const seen: { heldAtAbort: number | null } = { heldAtAbort: null };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'abort' && seen.heldAtAbort === null) {
      seen.heldAtAbort = await ctx.countFetchHolds();
    }

    return forward();
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ctx.updateOpenedTicket({ name: 'renamed' });

  await expect(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ).rejects.toThrow();

  await waitFor(async () => {
    const holds = await ctx.countFetchHolds();
    const tickets = await listMoveTickets(ctx.target.db);

    expect({ holds, tickets }).toStrictEqual({ holds: 0, tickets: [] });
  });

  const kept = await readImpById(ctx.source.db, created.id);
  const dropped = await readImpByName(ctx.target.db, 'dev');

  expect(seen.heldAtAbort).toBeGreaterThan(0);
  expect(ctx.readSenderCalls()).toContain('abort');
  expect(ctx.readSenderCalls()).not.toContain('accept');
  expect(kept?.moveState).toBeNull();
  expect(dropped).toBeUndefined();
});

test('it logs the step and the reason of a refused set with its ticket, which the abort does not carry', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest();

  await ctx.stockImages();
  await ctx.createStopped('dev');

  ctx.updateOpenedTicket({ name: 'renamed' });

  const sent = await toSettledResult(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  );

  invariant(sent.status === 'rejected');

  const ticketId = /ticket (?<id>[\w-]+)\)/u.exec(String(sent.reason))?.groups?.['id'] ?? 'none';

  // each host logs on its own, so either line may land after the refused send answers
  await waitFor(() => {
    expect(logs).toSatisfyAny(
      (line: string) =>
        line.includes(`move over a set ${ticketId} failed at its check step`) &&
        line.includes('the ticket is for renamed, not dev'),
    );

    expect(logs).toSatisfyAny((line: string) =>
      line.includes(`receiver gave up move ${ticketId};`),
    );
  });
});

test('it keeps the fetched copy of a refused set while the abort reply is lost', async () => {
  const ctx = await setupTest();

  const seen: { heldAtRetry: number | null; isLost: boolean } = {
    heldAtRetry: null,
    isLost: false,
  };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'abort' && !seen.isLost) {
      seen.isLost = true;

      return new Response('lost', { status: 502 });
    }

    if (seen.isLost && seen.heldAtRetry === null) {
      seen.heldAtRetry = await ctx.countFetchHolds();
    }

    return forward();
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ctx.updateOpenedTicket({ name: 'renamed' });

  await ctx.sourceApp.client.moves
    .send({ name: 'dev', to: ctx.targetIssuer })
    .catch(() => 'refused');

  await waitFor(async () => {
    const holds = await ctx.countFetchHolds();

    expect(holds).toBe(0);
  });

  const kept = await readImpById(ctx.source.db, created.id);

  expect(seen.heldAtRetry).toBeGreaterThan(0);
  expect(kept?.moveState).toBeNull();
});

test('it frees the room of a fetch that stored nothing while the sender does not answer the abort', async () => {
  const ctx = await setupTest();

  const seen = { isAbortLost: true, aborts: 0 };

  ctx.setOnCall((call, forward) => {
    if (call === 'blob') {
      return Promise.reject(new Error('the blob read failed'));
    }

    if (call === 'abort' && seen.isAbortLost) {
      seen.aborts += 1;

      return Promise.resolve(new Response('lost', { status: 502 }));
    }

    return forward();
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  const sending = ctx.sendMove('dev');

  await waitFor(async () => {
    const room = await ctx.target.diskBudget.readStatus();

    expect({ aborts: seen.aborts > 0, pendingBytes: room.pendingBytes }).toStrictEqual({
      aborts: true,
      pendingBytes: 0,
    });
  });

  const holds = await ctx.countFetchHolds();

  seen.isAbortLost = false;

  await sending;

  await ctx.waitForAborted(created.id);

  expect(holds).toBe(0);
});

test('it keeps the room of a fetch whose copy it cannot read while the sender does not answer the abort', async () => {
  const failure = buildTransactionFailure();

  const ctx = await setupTest({ target: { wrapDatabase: failure.wrap } });

  const seen = { isAbortLost: true, aborts: 0 };

  ctx.setOnCall((call, forward) => {
    if (call === 'blob') {
      failure.armRead('file_holds');

      return Promise.reject(new Error('the blob read failed'));
    }

    if (call === 'abort' && seen.isAbortLost) {
      seen.aborts += 1;

      return Promise.resolve(new Response('lost', { status: 502 }));
    }

    return forward();
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  const sending = ctx.sendMove('dev');

  await waitFor(() => {
    expect(seen.aborts).toBeGreaterThan(0);
  });

  const room = await ctx.target.diskBudget.readStatus();

  seen.isAbortLost = false;

  await sending;

  await ctx.waitForAborted(created.id);

  expect(room.pendingBytes).toBeGreaterThan(0);
});

test('it keeps the room of a fetched copy until the sender answers the abort', async () => {
  const ctx = await setupTest();

  const seen = { isAbortLost: true, aborts: 0 };

  ctx.setOnCall((call, forward) => {
    if (call === 'abort' && seen.isAbortLost) {
      seen.aborts += 1;

      return Promise.resolve(new Response('lost', { status: 502 }));
    }

    return forward();
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  ctx.updateOpenedTicket({ name: 'renamed' });

  const sending = ctx.sendMove('dev');

  await waitFor(() => {
    expect(seen.aborts).toBeGreaterThan(0);
  });

  const room = await ctx.target.diskBudget.readStatus();
  const holds = await ctx.countFetchHolds();
  const [ticket] = await listMoveTickets(ctx.target.db);

  invariant(ticket !== undefined, 'the receiver holds no ticket');

  seen.isAbortLost = false;

  await sending;

  await ctx.waitForAborted(created.id);

  const after = await ctx.target.diskBudget.readStatus();

  expect({ pendingBytes: room.pendingBytes, isCopyKept: holds > 0 }).toStrictEqual({
    pendingBytes: ticket.bytes,
    isCopyKept: true,
  });

  expect(after.pendingBytes).toBe(0);
});

test.each(['index', 'blob'])(
  'it finishes the move when impd restarts at its first read of %s',
  async (parkedCall) => {
    const ctx = await setupTest();

    await ctx.stockImages();

    const parked = ctx.parkFirst(parkedCall);

    const created = await ctx.createStopped('dev');

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await parked;

    await ctx.target.restartImpd();

    const sent = await sending;
    const moved = await readImpById(ctx.target.db, created.id);
    const left = await readImpById(ctx.source.db, created.id);
    const tickets = await listMoveTickets(ctx.target.db);

    expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
    expect(moved).toMatchObject({ name: 'dev', moveState: null });
    expect(left).toBeUndefined();
    expect(ctx.commits).toStrictEqual(['dev']);
    expect(ctx.readSenderCalls()).toStrictEqual(['accept', 'done']);
    expect(tickets).toStrictEqual([]);
  },
);

test('it asks after a lost accept answer, keeps the imp received through a restart, and commits on the outcome', async () => {
  // the restart has to come between the failed ask and the next one, which the real 1 s wait between
  // asks leaves room for
  const ctx = await setupTest({
    target: { boundaries: { moves: { pickWaitMs: (delayMs) => delayMs } } },
  });

  const state = { failedAsks: 0 };

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await forward();

      throw new Error('the answer to the accept was lost');
    }

    if (call === 'ask' && state.failedAsks === 0) {
      state.failedAsks += 1;
      throw new Error('the sender cannot be reached');
    }

    return forward();
  });

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await waitFor(() => {
    expect(state.failedAsks).toBe(1);
  });

  const beforeRestart = await readImpById(ctx.target.db, created.id);

  const commitsBeforeRestart = [...ctx.commits];

  // The receive owns this disk until the sender's answer arrives, even without a target ID.
  invariant(beforeRestart);
  truncateSync(ctx.target.storage.resolveImpPaths(created.id).disk, beforeRestart.diskBytes + 4096);

  await ctx.target.restartImpd();

  const sent = await sending;
  const after = await readImpById(ctx.target.db, created.id);

  expect(beforeRestart).toMatchObject({ moveState: 'receiving', state: 'stopped' });
  expect(after?.diskBytes).toBe(beforeRestart.diskBytes);
  expect(commitsBeforeRestart).toStrictEqual([]);
  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(after).toMatchObject({ moveState: null });
  expect(ctx.commits).toStrictEqual(['dev']);
  expect(ctx.readSenderCalls()).toStrictEqual(['accept', 'ask', 'ask', 'done']);
});

test('it finishes the done of a committed imp after a restart, and commits once', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const parked = ctx.parkFirst('done');

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await parked;

  const committed = await readImpById(ctx.target.db, created.id);

  await ctx.target.restartImpd();

  await sending;

  await waitFor(async () => {
    const left = await readImpById(ctx.source.db, created.id);
    const tickets = await listMoveTickets(ctx.target.db);

    expect({ left, tickets }).toStrictEqual({ left: undefined, tickets: [] });
  });

  const kept = await readImpById(ctx.target.db, created.id);

  expect(committed).toMatchObject({ moveState: null });
  expect(kept).toMatchObject({ moveState: null });
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it drops the received imp and its holds on an aborted answer, and the sender frees its imp', async () => {
  const ctx = await setupTest();

  const seen: { moveState: string | null | undefined } = { moveState: undefined };

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      const receiving = await readImpByName(ctx.target.db, 'dev');

      seen.moveState = receiving?.moveState;

      await ctx.sourceApp.client.moves.abort({ name: 'dev' });
    }

    return forward();
  });

  const created = await ctx.createStopped('dev');

  await expect(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ).rejects.toThrow();

  await waitFor(async () => {
    const dropped = await readImpByName(ctx.target.db, 'dev');
    const holds = await ctx.countFetchHolds();
    const tickets = await listMoveTickets(ctx.target.db);

    expect({ dropped, holds, tickets }).toStrictEqual({
      dropped: undefined,
      holds: 0,
      tickets: [],
    });
  });

  const kept = await readImpById(ctx.source.db, created.id);

  expect(seen.moveState).toBe('receiving');
  expect(kept).toMatchObject({ name: 'dev', moveState: null });
  expect(ctx.commits).toStrictEqual([]);
});

test('it drops a staged copy after losing the reply to an accept that found a revoked grant', async () => {
  const ctx = await setupTest({ isGrantsKept: true });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  for (const side of [ctx.source, ctx.target]) {
    await side.secrets.addSecret({ name: 'registry', kind: 'npm', value: 'npm_test_registry' });
  }

  await seedGrant(ctx.source, 'dev', 'registry');

  const seen: { written: readonly Grant[] } = { written: [] };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept' && seen.written.length === 0) {
      seen.written = await listGrants(ctx.target, 'dev');

      await revokeGrant(ctx.source, 'dev', 'registry');
      await forward();

      throw new Error('the reply was lost');
    }

    return forward();
  });

  await ctx.sendMove('dev');
  await ctx.waitForAborted(created.id);

  expect(seen.written).toStrictEqual([{ secret: 'registry', filter: null, scope: null }]);

  const outcomes = await ctx.readOutcomes();

  expect(outcomes).toStrictEqual([{ outcome: 'aborted' }]);
  expect(ctx.readSenderCalls()).toContain('ask');

  const holds = await ctx.countFetchHolds();
  const left = await listGrantedRules(ctx.target.db, created.id);

  expect(holds).toBe(0);
  expect(left).toStrictEqual([]);
  expect(ctx.commits).toStrictEqual([]);
});

test('it takes a ninth move from one host after eight finished ones', async () => {
  const ctx = await setupTest();

  const names = Array.from({ length: 9 }, (_, index) => `dev-${String(index)}`);

  await ctx.stockImages();

  for (const name of names) {
    await ctx.createStopped(name);
  }

  // eight moves may be open at once, and the ninth waits until they are done
  const first = await Promise.all(
    names
      .slice(0, 8)
      .map((name) => ctx.sourceApp.client.moves.send({ name, to: ctx.targetIssuer })),
  );

  const ninth = await ctx.sourceApp.client.moves.send({ name: 'dev-8', to: ctx.targetIssuer });
  const tickets = await listMoveTickets(ctx.target.db);

  expect([...first, ninth]).toStrictEqual(
    names.map(() => ({ ticketId: expect.any(String), phase: 'committed' })),
  );

  expect(ctx.commits.toSorted()).toStrictEqual(names);
  expect(tickets).toStrictEqual([]);
});

test('it publishes a set header that carries the plain and the filtered grants', async () => {
  const ctx = await setupTest();

  const published: { index: unknown } = { index: undefined };

  await ctx.stockImages();
  await ctx.createStopped('dev');
  await ctx.sourceApp.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_GRANTED01' });
  await ctx.sourceApp.client.secrets.add({ name: 'npm', kind: 'npm', value: 'npm_GRANTED02' });
  await ctx.sourceApp.client.grants.add({ name: 'dev', secret: 'npm' });

  await ctx.sourceApp.client.grants.add({
    name: 'dev',
    secret: 'gh',
    filter: { methods: ['GET'], paths: ['/repos/**'] },
  });

  ctx.setOnCall(async (call, forward) => {
    const response = await forward();

    if (call === 'index' && response.status === 200) {
      published.index ??= await response.clone().json();
    }

    return response;
  });

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  const index = OciIndexSchema.parse(published.index);
  const parsed = parseSetHeader(index.annotations, false);
  const header = 'header' in parsed ? parsed.header : undefined;

  expect(header?.version).toBe(1);
  expect(index.annotations[MOVE_HEADER_ANNOTATION]).not.toContain('"parts":');

  expect(header?.imp).toMatchObject({
    grants: ['npm'],
    filteredGrants: [{ secret: 'gh', filter: { methods: ['GET'], paths: ['/repos/**'] } }],
    scopedGrants: [],
    grantsScoped: true,
  });
});

test('it logs a part’s omission without a count of grants', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest({
    isShared: true,
    source: {
      boundaries: {
        stopParts: [
          {
            name: 'catalog',
            readMoveOmission: () => Promise.resolve({ count: 2, what: 'catalog item(s)' }),
          },
        ],
      },
    },
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');
  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const received = await ctx.targetApp.client.imps.get({ name: created.id });

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(received.id).toBe(created.id);
  expect(logs.some((line) => line.includes('grant(s)'))).toBe(false);
  expect(logs.some((line) => line.includes('2 catalog item(s)'))).toBe(true);
});

test('it keeps no grant, and logs each one with the fix, when the target trusts the sender without --grants', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest();

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.stockImages();
  await ctx.createStopped('dev');

  for (const side of [ctx.source, ctx.target]) {
    await side.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });
    await side.secrets.addSecret({ name: 'claude', kind: 'anthropic', value: 'sk-ant-real' });

    await side.secrets.addSecret({
      name: 'app',
      kind: 'github-app',
      value: app.privateKey,
      githubApp: { clientId: 'Iv1.fakeclient' },
    });
  }

  await seedGrant(ctx.source, 'dev', 'npm');

  await seedGrant(ctx.source, 'dev', 'claude', {
    filter: { methods: ['POST'], paths: ['/v1/messages'] },
  });

  await seedGrant(ctx.source, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const rows = await listGrants(ctx.target, 'dev');

  const notKept = logs.filter((line) => line.includes('not kept'));

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(rows).toStrictEqual([]);

  expect(notKept).toStrictEqual([
    expect.stringContaining(
      'WARNING impd.move imp=dev grant npm not kept: host source is trusted without --grants; run impz hosts trust source --key <file> --grants on this host, repeating its --url if it has one, or grant again',
    ),
    expect.stringContaining(
      'WARNING impd.move imp=dev grant claude not kept: host source is trusted without --grants; run impz hosts trust source --key <file> --grants on this host, repeating its --url if it has one, or grant again',
    ),
    expect.stringContaining(
      'WARNING impd.move imp=dev grant app not kept: host source is trusted without --grants; run impz hosts trust source --key <file> --grants on this host, repeating its --url if it has one, or grant again',
    ),
  ]);
});

test('it moves an unexposed imp with the policy and grants committed before the move mark', async () => {
  const ctx = await setupTest({ isGrantsKept: true });

  await ctx.stockImages();

  const imp = await ctx.createStopped('dev');

  await seedImpExposure(ctx.source.db, imp.id, { auth: 'none', user: null, hash: null });

  for (const host of [ctx.sourceApp, ctx.targetApp]) {
    await host.client.secrets.add({ name: 'registry', kind: 'npm', value: 'fake-registry-token' });
    await host.client.secrets.add({ name: 'other', kind: 'anthropic', value: 'fake-other-token' });
  }

  const policy = { mode: 'box', allow: ['registry.npmjs.org'] } as const;

  await ctx.sourceApp.client.imps.setPolicy({ name: 'dev', policy });
  await ctx.sourceApp.client.grants.add({ name: 'dev', secret: 'registry' });
  await ctx.sourceApp.client.grants.add({ name: 'dev', secret: 'other' });
  await ctx.sourceApp.client.grants.remove({ name: 'dev', secret: 'other' });
  await ctx.sourceApp.client.imps.unexpose({ name: 'dev' });

  const moved = await ctx.runMove('dev');

  expect({
    moved,
    policy: await ctx.targetApp.client.imps.policy({ name: 'dev' }),
    grants: await ctx.targetApp.client.grants.listNames({ name: 'dev' }),
  }).toStrictEqual({
    moved: { ticketId: expect.any(String), phase: 'committed' },
    policy,
    grants: ['registry'],
  });
});

test('it carries the policy but leaves network membership behind on a cold move', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();
  await ctx.createStopped('kiln');

  const source = ctx.sourceApp.client;
  const target = ctx.targetApp.client;

  await source.imps.setPolicy({
    name: 'kiln',
    policy: { mode: 'box', allow: ['packages.example.test'] },
  });

  await source.networks.create({ name: 'ceramics' });
  await source.networks.join({ name: 'kiln', network: 'ceramics' });
  await target.networks.create({ name: 'ceramics' });

  const moved = await ctx.runMove('kiln');
  const networks = await target.networks.list();

  expect({
    moved,
    policy: await target.imps.policy({ name: 'kiln' }),
    members: networks.map((entry) => [entry.name, entry.imps]),
  }).toStrictEqual({
    moved: { ticketId: expect.any(String), phase: 'committed' },
    policy: { mode: 'box', allow: ['packages.example.test'] },
    members: [['ceramics', []]],
  });
});

test('it keeps a plain grant, a filtered grant and a scoped github-app grant with its repo pins on the target', async () => {
  const ctx = await setupTest({ isGrantsKept: true });

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  for (const side of [ctx.source, ctx.target]) {
    await side.secrets.addSecret({ name: 'claude', kind: 'anthropic', value: 'sk-ant-real' });
    await side.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });

    await side.secrets.addSecret({
      name: 'app',
      kind: 'github-app',
      value: app.privateKey,
      githubApp: { clientId: 'Iv1.fakeclient' },
    });
  }

  await seedGrant(ctx.source, 'dev', 'npm');

  await seedGrant(ctx.source, 'dev', 'claude', {
    filter: { methods: ['POST'], paths: ['/v1/messages'] },
  });

  await seedGrant(ctx.source, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  await revokeGrant(ctx.source, 'dev', 'app');

  await seedUncheckedGrant(ctx.source, 'dev', 'app', {
    filter: undefined,
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    repoPins: [{ name: 'octo-org/widgets', id: 1000 }],
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const grants = await listGrants(ctx.target, 'dev');
  const copied = await readCopiedGrants(ctx.target.db, created.id);

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });

  expect(grants).toStrictEqual([
    {
      secret: 'app',
      filter: null,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    },
    { secret: 'claude', filter: { methods: ['POST'], paths: ['/v1/messages'] }, scope: null },
    { secret: 'npm', filter: null, scope: null },
  ]);

  expect(copied.scopedGrants[0]?.repoPins).toStrictEqual([{ name: 'octo-org/widgets', id: 1000 }]);
});

test('it moves no github-app grant that has no scope, so the target’s secret of the same name and another kind never takes it', async () => {
  const ctx = await setupTest({ isGrantsKept: true });

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.stockImages();
  await ctx.createStopped('dev');

  await ctx.source.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  await ctx.target.secrets.addSecret({ name: 'app', kind: 'npm', value: 'npm_real' });

  // the state the upgrade to owner-named scopes leaves: a github-app grant with no scope
  await seedUncheckedGrant(ctx.source, 'dev', 'app', { filter: undefined, scope: null });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const grants = await listGrants(ctx.target, 'dev');

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(grants).toStrictEqual([]);
});

test('it leaves a scoped grant behind, and logs it, when the target’s secret is of another App', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest({ isGrantsKept: true });

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });
  const other = ctx.github.apps.seed({ clientID: 'Iv1.otherclient' });

  await ctx.stockImages();
  await ctx.createStopped('dev');

  await ctx.source.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  await ctx.target.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: other.privateKey,
    githubApp: { clientId: 'Iv1.otherclient' },
  });

  await seedGrant(ctx.source, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const kept = await listGrants(ctx.target, 'dev');

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(kept).toStrictEqual([]);

  expect(logs).toContainEqual(
    expect.stringContaining('WARNING impd.move imp=dev grant app not kept: '),
  );
});

test('it leaves a plain grant behind, and logs it, when the target’s secret of that name is a github-app secret', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest({ isGrantsKept: true });

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.stockImages();
  await ctx.createStopped('dev');
  await ctx.source.secrets.addSecret({ name: 'deploy', kind: 'github', value: 'ghp_real' });

  await seedGrant(ctx.source, 'dev', 'deploy');

  await ctx.target.secrets.addSecret({
    name: 'deploy',
    kind: 'github-app',
    value: app.privateKey,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const kept = await listGrants(ctx.target, 'dev');

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(kept).toStrictEqual([]);

  expect(logs).toContainEqual(
    expect.stringContaining(
      'WARNING impd.move imp=dev grant deploy not kept: secret deploy is a github-app secret, so its grant needs a scope',
    ),
  );
});

test('it makes the staged imp with its grants in one commit, and leaves each once when impd restarts after it', async () => {
  const killer = buildOperationKiller({ stopAt: 1, moment: 'after-commit', table: 'imps' });

  const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();
  await ctx.createStopped('dev');

  for (const side of [ctx.source, ctx.target]) {
    await side.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });
    await side.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });
  }

  await seedGrant(ctx.source, 'dev', 'npm');
  await seedGrant(ctx.source, 'dev', 'gh');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const staged = await listGrants(ctx.target, 'dev');

  await ctx.target.restartImpd();

  const sent = await sending;
  const kept = await listGrants(ctx.target, 'dev');

  const grants = [
    { secret: 'gh', filter: null, scope: null },
    { secret: 'npm', filter: null, scope: null },
  ];

  expect({ sent, staged, kept }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    staged: grants,
    kept: grants,
  });
});

test('it leaves no grant when impd restarts with the imp staged and the target then stops trusting the sender with --grants', async () => {
  const killer = buildOperationKiller({ stopAt: 1, moment: 'after-commit', table: 'grants' });

  const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();
  await ctx.createStopped('dev');

  for (const side of [ctx.source, ctx.target]) {
    await side.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });
    await side.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });
  }

  await seedGrant(ctx.source, 'dev', 'npm');
  await seedGrant(ctx.source, 'dev', 'gh');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const sourceKey = await ctx.sourceApp.client.hosts.readKey();
  const trusted = await readTrustedIssuer(ctx.target.db, sourceKey.issuer);

  invariant(trusted);

  await writeTrustedIssuer(ctx.target.db, { ...trusted, isGrantsKept: false }, () => ({
    action: 'update',
  }));

  await ctx.target.restartImpd();

  const sent = await sending;
  const grants = await listGrants(ctx.target, 'dev');

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(grants).toStrictEqual([]);
});

test('it drops and names the grants of a sender that lost its trust in the commit that makes the imp live here', async () => {
  const logs = captureImpdLogs();
  const killer = buildOperationKiller({ stopAt: 2, moment: 'after-commit', table: 'grants' });

  const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();
  await ctx.createStopped('dev');

  for (const side of [ctx.source, ctx.target]) {
    await side.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });
  }

  await seedGrant(ctx.source, 'dev', 'npm');

  const sourceKey = await ctx.sourceApp.client.hosts.readKey();
  const trusted = await readTrustedIssuer(ctx.target.db, sourceKey.issuer);

  invariant(trusted);

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await writeTrustedIssuer(ctx.target.db, { ...trusted, isGrantsKept: false }, () => ({
        action: 'update',
      }));
    }

    return forward();
  });

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const imp = await readImpByName(ctx.target.db, 'dev');
  const grants = await listGrants(ctx.target, 'dev');

  await ctx.target.restartImpd();

  await sending;

  expect({
    moveState: imp?.moveState,
    grants,
    notKept: logs.filter((line) => line.includes('not kept')),
  }).toStrictEqual({
    moveState: null,
    grants: [],
    notKept: [expect.toInclude('grant npm not kept: host source is trusted without --grants')],
  });
});

test('it keeps no grant, and logs each one once, when the target stops trusting the sender with --grants after the imp is created', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest({ isGrantsKept: true });

  const app = ctx.github.apps.seed({ clientID: 'Iv1.fakeclient' });

  await ctx.stockImages();
  await ctx.createStopped('dev');

  for (const side of [ctx.source, ctx.target]) {
    await side.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });

    await side.secrets.addSecret({
      name: 'app',
      kind: 'github-app',
      value: app.privateKey,
      githubApp: { clientId: 'Iv1.fakeclient' },
    });
  }

  await seedGrant(ctx.source, 'dev', 'npm');

  await seedGrant(ctx.source, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  const hosts = await ctx.targetApp.client.hosts.listTrusted();

  const trusted = hosts.find((host) => host.name === 'source');

  invariant(typeof trusted?.url === 'string');

  const sourceKey = await ctx.sourceApp.client.hosts.readKey();

  const trust = { name: 'source', key: sourceKey.key, url: trusted.url };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await ctx.targetApp.client.hosts.trust(trust);
    }

    return forward();
  });

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const rows = await listGrants(ctx.target, 'dev');

  const notKept = logs.filter((line) => line.includes('not kept'));

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(rows).toStrictEqual([]);

  expect(notKept).toStrictEqual([
    expect.stringContaining(
      'WARNING impd.move imp=dev grant app not kept: host source is trusted without --grants; run impz hosts trust source --key <file> --grants on this host, repeating its --url if it has one, or grant again',
    ),
    expect.stringContaining(
      'WARNING impd.move imp=dev grant npm not kept: host source is trusted without --grants; run impz hosts trust source --key <file> --grants on this host, repeating its --url if it has one, or grant again',
    ),
  ]);
});

test('it leaves no grant row on the target when the sender aborts the move', async () => {
  const ctx = await setupTest({ isGrantsKept: true });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  for (const side of [ctx.source, ctx.target]) {
    await side.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });
  }

  await seedGrant(ctx.source, 'dev', 'npm');

  const state: { written: readonly Grant[] } = { written: [] };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      // the create step has restored the grant by the time the receiver accepts
      state.written = await listGrants(ctx.target, 'dev');

      await ctx.sourceApp.client.moves.abort({ name: 'dev' });
    }

    return forward();
  });

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).catch(() => {});

  await waitFor(async () => {
    const dropped = await readImpByName(ctx.target.db, 'dev');
    const left = await listGrantedRules(ctx.target.db, created.id);

    expect({ dropped, left }).toStrictEqual({ dropped: undefined, left: [] });
  });

  expect(state.written).toStrictEqual([{ secret: 'npm', filter: null, scope: null }]);
});

test('it removes its ticket and keeps the imp when the sender no longer has the ticket at done', async () => {
  const ctx = await setupTest();

  const state: { pruned: number | null } = { pruned: null };

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'done' && state.pruned === null) {
      await forward();

      // the finished ticket is pruned, so the next done meets a sender that has none
      state.pruned = await removeFinishedSendTickets(
        ctx.source.db,
        () => Number.MAX_SAFE_INTEGER,
        () => Promise.resolve(true),
      );

      throw new Error('the answer to the done was lost');
    }

    return forward();
  });

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  // the sender's wait ends with an error at its next poll once its ticket is pruned, which can come
  // before the restart below ends, so the rejection is handled from the start
  const settled = Promise.allSettled([sending]);

  await waitFor(() => {
    expect(state.pruned).not.toBeNull();
  });

  await ctx.target.restartImpd();

  await settled;

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);

    expect(tickets).toStrictEqual([]);
  });

  const kept = await readImpById(ctx.target.db, created.id);

  expect(kept).toMatchObject({ name: 'dev', moveState: null });

  expect({ pruned: state.pruned, calls: ctx.readSenderCalls() }).toStrictEqual({
    pruned: 1,
    calls: ['accept', 'done', 'done'],
  });

  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it logs no failure of a fetch that a restart of the receiver cut when its read fails after the stop, and finishes the move', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const held = ctx.holdFirst('blob');

  const created = await ctx.createStopped('dev');

  const sending = Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  await held.entered;

  const logs = captureImpdLogs();

  await ctx.target.restartImpd();

  held.drop(new Error('the sender dropped the connection'));

  await sending;

  await ctx.waitForCommitted(created.id);

  expect(
    logs.filter((line) => /will retry|failed at its \w+ step|operation \S+ stopped/v.test(line)),
  ).toStrictEqual([]);
});

test('it asks first after a restart between its accept record and the accept, and accepts again when the ask finds no outcome', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const parked = ctx.parkFirst('accept');

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await parked;

  await ctx.target.restartImpd();

  const sent = await sending;
  const moved = await readImpById(ctx.target.db, created.id);

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved).toMatchObject({ name: 'dev', moveState: null });
  expect(ctx.readSenderCalls()).toStrictEqual(['accept', 'ask', 'accept', 'done']);
});

test('it finishes the abort of a refused set when impd restarts as the abort is sent, and drops the copy after the sender aborted', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const parked = ctx.parkFirst('abort');

  const created = await ctx.createStopped('dev');

  ctx.updateOpenedTicket({ name: 'renamed' });

  const sending = Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  await parked;

  const seen: { heldAtAbort: number | null } = { heldAtAbort: null };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'abort' && seen.heldAtAbort === null) {
      seen.heldAtAbort = await ctx.countFetchHolds();
    }

    return forward();
  });

  await ctx.target.restartImpd();

  const settled = await sending;

  const answer = settled[0]?.status === 'fulfilled' ? 'sent' : 'refused';

  await waitFor(async () => {
    const holds = await ctx.countFetchHolds();
    const tickets = await listMoveTickets(ctx.target.db);

    expect({ holds, tickets }).toStrictEqual({ holds: 0, tickets: [] });
  });

  const kept = await readImpById(ctx.source.db, created.id);
  const targetImp = await readImpByName(ctx.target.db, 'dev');

  expect({ answer, moveState: kept?.moveState, targetImp }).toStrictEqual({
    answer: 'refused',
    moveState: null,
    targetImp: undefined,
  });

  // the first abort was cut by the restart, so a second one is sent while the copy is still held
  expect(ctx.readSenderCalls().filter((call) => call === 'abort').length).toBeGreaterThan(1);
  expect(seen.heldAtAbort).toBeGreaterThan(0);
});

test('it keeps the fetched copy until the sender answers an abort that a restart cut after the imp could not be created', async () => {
  const killer = buildOperationKiller({ stopAt: 16, moment: 'after-commit' });

  const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sending = Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  await killer.stopped;

  // the ticket names another imp than the set's header, as a change between the checks would
  const [ticket] = await listMoveTickets(ctx.target.db);

  invariant(ticket !== undefined, 'the receiver holds no ticket');

  await updateMoveTicket(ctx.target.db, ticket?.id ?? '', { name: 'other' });

  const parked = ctx.parkFirst('abort');

  await ctx.target.restartImpd();

  await parked;

  const seen: { heldAtAbort: number | null } = { heldAtAbort: null };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'abort' && seen.heldAtAbort === null) {
      seen.heldAtAbort = await ctx.countFetchHolds();
    }

    return forward();
  });

  await ctx.target.restartImpd();

  await sending;

  await waitFor(async () => {
    const holds = await ctx.countFetchHolds();

    expect(holds).toBe(0);
  });

  const kept = await readImpById(ctx.source.db, created.id);

  expect(seen.heldAtAbort).toBeGreaterThan(0);
  expect(kept?.moveState).toBeNull();
});

// the create adds the row, stores the size of the disk and leaves the imp stopped
test.each(
  [1, 2, 3].flatMap((write) =>
    (['before-commit', 'after-commit'] as const).map((moment) => ({ write, moment })),
  ),
)(
  "it finishes the move when impd restarts at the $moment of write $write to the imp's row",
  async (row) => {
    const killer = buildOperationKiller({ stopAt: row.write, moment: row.moment, table: 'imps' });
    const logs = captureImpdLogs();

    const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

    await ctx.stockImages();

    const created = await ctx.createStopped('dev');

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await killer.stopped;

    await ctx.target.restartImpd();

    const sent = await sending;
    const moved = await readImpById(ctx.target.db, created.id);
    const left = await readImpById(ctx.source.db, created.id);

    // the end-to-end kill journey reads the same line from the restarted impd's log
    const recovered = logs.filter((line) =>
      line.includes('of kind move-receive was open at startup'),
    );

    await waitFor(async () => {
      const holds = await ctx.countFetchHolds();
      const tickets = await listMoveTickets(ctx.target.db);

      expect({ holds, tickets }).toStrictEqual({ holds: 0, tickets: [] });
    });

    expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
    expect(moved).toMatchObject({ name: 'dev', state: 'stopped', moveState: null });
    expect(left).toBeUndefined();
    expect(recovered).toBeArrayOfSize(1);
  },
);

test('it finishes the move with the whole disk when impd restarts halfway through its copy', async () => {
  const cut = Promise.withResolvers<undefined>();
  const copies = { count: 0 };

  const ctx = await setupTest({
    target: {
      createStorage: (dataDir) => {
        const backend = createXfsBackend({
          run: runCommand,
          now: Date.now,
          dataDir,
          cloneFile: (source, target) => {
            copyFileSync(source, target);

            return Promise.resolve();
          },
        });

        return {
          ...backend,

          // the first copy stops halfway for good, as one that the death of impd cut
          createImpDisk: async (impId, source) => {
            copies.count += 1;

            await backend.createImpDisk(impId, source);

            if (copies.count === 1) {
              const disk = backend.resolveImpPaths(impId).disk;

              truncateSync(disk, 512 * 1024);

              cut.resolve(undefined);

              await new Promise(() => {});
            }
          },
        };
      },
    },
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sentDisk = Buffer.alloc(1024 ** 2, 7);

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, sentDisk);

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await cut.promise;

  await ctx.target.restartImpd();
  await ctx.requireOneOwner('dev');

  const sent = await sending;

  const disk = readFileSync(ctx.target.storage.resolveImpPaths(created.id).disk);

  expect({ sent, isWhole: disk.equals(sentDisk), copies: copies.count }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    isWhole: true,
    copies: 2,
  });

  await ctx.waitForCommitted(created.id);

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it frees the imp at the sender once a restart removes what is left of a create that failed', async () => {
  const failures = { starts: 0, removals: 0 };

  const ctx = await setupTest({
    target: {
      createStorage: (dataDir) => {
        failures.starts += 1;

        const isFirstStart = failures.starts === 1;
        const backend = createXfsBackend({ run: runCommand, now: Date.now, dataDir });

        return {
          ...backend,
          createImpDisk: () => Promise.reject(new Error('no space left on device')),
          removeImpDisk: (impId, checkpoints) => {
            if (isFirstStart) {
              failures.removals += 1;

              return Promise.reject(new Error('the disk is busy'));
            }

            return backend.removeImpDisk(impId, checkpoints);
          },
        };
      },
    },
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ignoreRejection(ctx.sendMove('dev'), 'the test reads the outcome of the move from the database');

  await waitFor(() => {
    const parked = ctx.target.impd.governed.operations.listParked();

    expect(parked.map((entry) => entry.kind).toSorted()).toStrictEqual(
      [CREATE_KIND, MOVE_RECEIVE_KIND].toSorted(),
    );
  });

  const claimed = await readImpById(ctx.source.db, created.id);

  await ctx.target.restartImpd();
  await ctx.waitForAborted(created.id);

  expect({ atStuck: claimed?.moveState, hasFailed: failures.removals > 0 }).toStrictEqual({
    atStuck: 'sending',
    hasFailed: true,
  });

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it leaves the staged imp of another ticket with the same imp ID when its own create fails', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');
  const image = await ctx.target.images.resolveImage('ubuntu');

  const release = Promise.withResolvers<undefined>();

  // the other ticket's create takes the imp ID first, once this move is past its header check
  const holding = ctx.target.imps.withImpId(created.id, () => release.promise);

  const winning = ctx.target.imps.createImp({
    id: created.id,
    name: 'dev',
    image,
    diskMib: 1,
    start: false,
    moveTicketId: 'the-other-ticket',
  });

  const sending = Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  await waitFor(async () => {
    const step = await ctx.target.db
      .selectFrom('operation_steps')
      .select('undo_record')
      .where('name', '=', 'create')
      .executeTakeFirst();

    expect(step?.undo_record).toBeString();
  });

  release.resolve(undefined);

  await holding;
  await winning;
  await sending;

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);

    expect(tickets).toStrictEqual([]);
  });

  const staged = await readImpById(ctx.target.db, created.id);

  expect(staged).toMatchObject({ moveState: 'receiving', moveTicketId: 'the-other-ticket' });
});

test('it fails the receive at its settle, with no retry, when its staged copy belongs to another ticket', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  // a bug hands the staged copy to another ticket while the sender takes the accept
  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await seedImpMoveTicket(ctx.target, created.id, 'the-other-ticket');
    }

    return forward();
  });

  ignoreRejection(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
    'the test reads the outcome of the move from the database',
  );

  await waitFor(async () => {
    const operation = await ctx.target.db
      .selectFrom('operations')
      .select(['state', 'current_step'])
      .where('kind', '=', 'move-receive')
      .executeTakeFirst();

    expect(operation).toStrictEqual({ state: 'failed', current_step: 'settle' });
  });

  const staged = await readImpById(ctx.target.db, created.id);

  expect(staged).toMatchObject({ moveState: 'receiving', moveTicketId: 'the-other-ticket' });
});

test('it commits the imp again, once, when the ticket write that ends its claim fails', async () => {
  const failure = { count: 0 };

  const ctx = await setupTest({ isGrantsKept: false });

  ctx.target.db.sqlite.function('fail_final_ticket_write', () => {
    failure.count += 1;

    if (failure.count === 1) {
      throw new Error('final ticket write failed once');
    }

    return 0;
  });

  await runSql(
    ctx.target.db,
    `CREATE TEMP TRIGGER fail_final_ticket_write
    BEFORE UPDATE OF committed_at ON move_tickets BEGIN SELECT fail_final_ticket_write(); END`,
  );

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sent = ctx.runMove('dev');

  ignoreRejection(sent, 'the test waits for the receiver to acknowledge the source');

  await waitFor(() => {
    expect(ctx.readSenderCalls()).toStrictEqual(['accept', 'done']);
  });

  const result = await sent;
  const target = await readImpById(ctx.target.db, created.id);
  const source = await readImpById(ctx.source.db, created.id);

  expect({
    result,
    moveState: target?.moveState,
    source,
    failure: failure.count,
    commits: ctx.commits,
  }).toStrictEqual({
    result: { ticketId: expect.any(String), phase: 'committed' },
    moveState: null,
    source: undefined,
    failure: 2,
    commits: ['dev'],
  });
});

test('it commits the imp once when impd restarts as the received imp is settled', async () => {
  const killer = buildOperationKiller({ stopAt: 4, moment: 'before-commit', table: 'imps' });

  const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const callsAtCut = ctx.readSenderCalls();

  const atCut = await readImpById(ctx.target.db, created.id);

  await ctx.target.restartImpd();

  const sent = await sending;
  const moved = await readImpById(ctx.target.db, created.id);
  const left = await readImpById(ctx.source.db, created.id);

  expect({ callsAtCut, moveStateAtCut: atCut?.moveState }).toStrictEqual({
    callsAtCut: ['accept'],
    moveStateAtCut: 'receiving',
  });

  expect(sent).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved).toMatchObject({ name: 'dev', moveState: null });
  expect(left).toBeUndefined();
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it reports the ticket of a move that the sender aborted in the status of its imp', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await ctx.sourceApp.client.moves.abort({ name: 'dev' });
    }

    return forward();
  });

  await ctx.createStopped('dev');

  const answer = await Promise.allSettled([
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ]);

  const status = await ctx.sourceApp.client.moves.status({ name: 'dev' });

  expect({ answer: answer[0]?.status, set: status.set, state: status.state }).toStrictEqual({
    answer: 'rejected',
    set: {
      ticketId: expect.any(String),
      phase: 'fetched',
      outcome: 'aborted',
      peer: ctx.targetIssuer,
    },
    state: null,
  });
});

test('it reports the phase of a move over a set in the status of its imp while the sender waits for the accept', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const seen: { status: Awaited<ReturnType<typeof ctx.sourceApp.client.moves.status>> | null } = {
    status: null,
  };

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      seen.status = await ctx.sourceApp.client.moves.status({ name: 'dev' });
    }

    return forward();
  });

  await ctx.createStopped('dev');
  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  expect({ set: seen.status?.set, state: seen.status?.state }).toStrictEqual({
    set: {
      ticketId: expect.any(String),
      phase: 'fetched',
      outcome: null,
      peer: ctx.targetIssuer,
    },
    state: 'sending',
  });
});

test('it moves an imp to the host that was trusted under the name the call gives', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');
  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: 'target' });
  const moved = await readImpById(ctx.target.db, created.id);

  expect({ sent, moved: moved?.name }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    moved: 'dev',
  });
});

test('it refuses a move to a host name that no trust holds, and leaves the imp as it was', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: 'nowhere' });

  await expect(sending).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  const kept = await readImpById(ctx.source.db, created.id);

  expect(kept).toMatchObject({ state: 'stopped', moveState: null });
});

test('it finishes a move that began before the receiver turned the setting off', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const parked = ctx.parkFirst('accept');

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await parked;

  await ctx.target.restartImpd(undefined, { env: { IMP_MOVE_SETS: 'false' } });

  const sent = await sending;
  const moved = await readImpById(ctx.target.db, created.id);
  const tickets = await listMoveTickets(ctx.target.db);

  expect({ sent, moved: moved?.moveState, tickets }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    moved: null,
    tickets: [],
  });
});

test('it receives a sparse disk whose data fits the room of the host though its length does not', async () => {
  const ctx = await setupTest({ target: { env: { IMP_DISK_RESERVE_GIB: '1' } } });

  await ctx.stockImages();
  await ctx.createStopped('dev', 16);

  ctx.target.diskUsage.availableBytes = 1024 ** 3 + 4 * 1024 ** 2;

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect({ sent, diskBytes: moved?.diskBytes }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    diskBytes: 16 * 1024 ** 2,
  });
});

test('it holds the room of the fetched disk once while a zfs host clones the imp disk from it', async () => {
  const targetZfs = buildStubZfsStorage('tank/imp');
  const budget: { read: () => Promise<number> } = { read: () => Promise.resolve(-1) };
  const pendingAtCreate: number[] = [];

  const ctx = await setupTest({
    target: {
      createStorage: (dataDir) => {
        const storage = targetZfs.createStorage(dataDir);

        return {
          ...storage,
          createImpDisk: async (impId, source) => {
            const pendingBytes = await budget.read();

            pendingAtCreate.push(pendingBytes);

            await storage.createImpDisk(impId, source);
          },
        };
      },
    },
  });

  budget.read = async () => {
    const status = await ctx.target.diskBudget.readStatus();

    return status.pendingBytes;
  };

  await createUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.createStopped('dev');

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  expect({ sent, pendingAtCreate }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    pendingAtCreate: [1024 * 1024],
  });
});

// The release delay of a zfs host is 20 s on impd's own timer, which never fires within the test,
// so each charge the move leaves behind stays pending. The free space drops by the move's data
// once the fetch stages it, as a zfs host's does once the write commits.
test.each([1.5, 2.5])(
  'it moves an imp to a zfs host whose free space past its reserve is %s times the data',
  async (freeDataTimes) => {
    const MIB = 1024 * 1024;
    const RESERVE_BYTES = 1024 ** 3;
    const targetZfs = buildStubZfsStorage('tank/b');
    const usage: { drop: () => void } = { drop: () => {} };

    const ctx = await setupTest({
      target: {
        env: { IMP_STORAGE_BACKEND: 'zfs', IMP_ZFS_ROOT: 'tank/b', IMP_DISK_RESERVE_GIB: '1' },
        createStorage: (dataDir) => {
          const storage = targetZfs.createStorage(dataDir);

          return {
            ...storage,
            writeArtifactTree: async (key, write) => {
              const writtenBytes = await storage.writeArtifactTree(key, write);

              usage.drop();

              return writtenBytes;
            },
          };
        },
      },
    });

    await createUbuntuImage(ctx.source);
    await createZfsUbuntuImage(ctx.target);

    await ctx.createStopped('dev');

    ctx.target.diskUsage.availableBytes = RESERVE_BYTES + freeDataTimes * MIB;

    // the stand-in disk holds a few bytes, and the sender counts the 1 MiB block that holds them
    usage.drop = () => {
      ctx.target.diskUsage.availableBytes -= MIB;
    };

    const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
    const moved = await readImpByName(ctx.target.db, 'dev');

    expect({ sent, moveState: moved?.moveState }).toStrictEqual({
      sent: { ticketId: expect.any(String), phase: 'committed' },
      moveState: null,
    });
  },
);

test('it moves an imp between two zfs hosts as a zfs-stream, and the target holds the same disk where a zfs imp keeps it', async () => {
  const logs = captureImpdLogs();
  const sourceZfs = buildStubZfsStorage('tank/a');
  const targetZfs = buildStubZfsStorage('tank/b');

  const ctx = await setupTest({
    source: { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) },
    target: { createStorage: (dataDir) => targetZfs.createStorage(dataDir) },
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  const created = await ctx.createStopped('dev');

  const sentDisk = readFileSync(ctx.source.storage.resolveImpPaths(created.id).disk);

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  const disk = ctx.target.storage.resolveImpPaths(created.id).disk;

  expect({ sent, isSame: readFileSync(disk).equals(sentDisk) }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    isSame: true,
  });

  expect(disk).toEndWith('/rootfs.ext4');
  expect(logs).toSatisfyAny((line: string) => /fetching set move\/\S+ as zfs-stream/v.test(line));
});

// The stand-in image's disk is 6 bytes, so an imp made with no disk size records a disk of 6
// bytes, which is no whole number of MiB.
test('it moves an imp whose disk is not a whole number of MiB as the disk file', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const image = await ctx.source.images.resolveImage('ubuntu');
  const created = await ctx.source.imps.createImp({ name: 'dev', image });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const sending = await readImpByName(ctx.source.db, 'dev');
  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect({ sentDiskBytes: sending?.diskBytes, sent, moved }).toStrictEqual({
    sentDiskBytes: 6,
    sent: { ticketId: expect.any(String), phase: 'committed' },
    moved: expect.objectContaining({
      id: created.id,
      state: 'stopped',
      moveState: null,
      diskBytes: 1024 * 1024,
    }),
  });
});

test('it moves an imp whose disk is not a whole number of MiB between two zfs hosts as a zfs-stream', async () => {
  const logs = captureImpdLogs();
  const sourceZfs = buildStubZfsStorage('tank/a');
  const targetZfs = buildStubZfsStorage('tank/b');

  const ctx = await setupTest({
    source: { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) },
    target: { createStorage: (dataDir) => targetZfs.createStorage(dataDir) },
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  const image = await ctx.source.images.resolveImage('ubuntu');
  const created = await ctx.source.imps.createImp({ name: 'dev', image });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const sending = await readImpByName(ctx.source.db, 'dev');
  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect({ sentDiskBytes: sending?.diskBytes, sent, moved }).toStrictEqual({
    sentDiskBytes: 6,
    sent: { ticketId: expect.any(String), phase: 'committed' },
    moved: expect.objectContaining({
      id: created.id,
      state: 'stopped',
      moveState: null,
      diskBytes: 1024 * 1024,
    }),
  });

  expect(logs).toSatisfyAny((line: string) => /fetching set move\/\S+ as zfs-stream/v.test(line));
});

test.each([
  ['its rename out of staging', 'zfs rename tank/b/artifacts/fetch-'],
  ['its mount at its own key, after the rename', 'mount -t zfs tank/b/artifacts/md-'],
])(
  'it leaves no received dataset or snapshot on a zfs target whose commit of the stream fails at %s',
  async (_label, failedCommand) => {
    const sourceZfs = buildStubZfsStorage('tank/a');
    const targetZfs = buildStubZfsStorage('tank/b');

    const ctx = await setupTest({
      source: { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) },
      target: { createStorage: (dataDir) => targetZfs.createStorage(dataDir) },
    });

    await createZfsUbuntuImage(ctx.source);
    await createZfsUbuntuImage(ctx.target);

    await ctx.createStopped('dev');

    const pool = targetZfs.readPool();

    const before = new Set([...pool.listDatasets(), ...pool.listSnapshots()]);

    pool.failOnce((command) => command.startsWith(failedCommand));

    await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).catch(() => {});

    await waitFor(() => {
      const after = [...pool.listDatasets(), ...pool.listSnapshots()];

      expect(after.filter((name) => !before.has(name))).toStrictEqual([]);
    });
  },
);

test('it refuses a set that carries a zfs-stream for a ticket of the disk file before zfs recv runs, and leaves the imp on the sender', async () => {
  const logs = captureImpdLogs();
  const sourceZfs = buildStubZfsStorage('tank/a');
  const targetZfs = buildStubZfsStorage('tank/b');

  // the target sees the disk file offered alone and picks it, and the sender reads a pick of the
  // stream, so it publishes the stream for a ticket of the file
  const ctx = await setupTest({
    source: { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) },
    target: { createStorage: (dataDir) => targetZfs.createStorage(dataDir) },
    hook: async (request, forward, hosts) => {
      if (!request.url.endsWith('/move/open')) {
        return forward();
      }

      const offered: unknown = await request.clone().json();

      const { streamBytes: _streamBytes, ...open } = MoveOpenSchema.parse(offered);

      const headers = new Headers(request.headers);

      headers.delete('content-length');

      const answer = await forward(
        new Request(request.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...open, formats: ['disk'] }),
        }),
      );

      const reply: unknown = await answer.json();

      return hosts.signAnswer(
        Response.json({ ...MoveOpenReplySchema.parse(reply), format: 'zfs-stream' }),
      );
    },
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  const created = await ctx.createStopped('dev');

  await expect(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ).rejects.toThrow();

  const kept = await readImpById(ctx.source.db, created.id);

  expect({
    moveState: kept?.moveState,
    receives: targetZfs.readPool().commands.filter((command) => command.startsWith('zfs recv')),
  }).toStrictEqual({ moveState: null, receives: [] });

  expect(logs).toSatisfyAny((line: string) =>
    /carries a zfs-stream part, which this fetch does not take/v.test(line),
  );
});

test.each([
  ['a zfs host to an xfs host', 'zfs', 'xfs'],
  ['an xfs host to a zfs host', 'xfs', 'zfs'],
] as const)('it moves an imp from %s with its disk as a file', async (_label, from, to) => {
  const logs = captureImpdLogs();
  const sourceZfs = buildStubZfsStorage('tank/a');
  const targetZfs = buildStubZfsStorage('tank/b');

  const ctx = await setupTest({
    source: from === 'zfs' ? { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) } : {},
    target: to === 'zfs' ? { createStorage: (dataDir) => targetZfs.createStorage(dataDir) } : {},
  });

  await (from === 'zfs' ? createZfsUbuntuImage(ctx.source) : createUbuntuImage(ctx.source));
  await (to === 'zfs' ? createZfsUbuntuImage(ctx.target) : createUbuntuImage(ctx.target));

  const created = await ctx.createStopped('dev');

  const sentDisk = readFileSync(ctx.source.storage.resolveImpPaths(created.id).disk);

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  const disk = ctx.target.storage.resolveImpPaths(created.id).disk;

  expect({ sent, isSame: readFileSync(disk).equals(sentDisk) }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    isSame: true,
  });

  expect(logs).toSatisfyAny((line: string) => /fetching set move\/\S+ as disk/v.test(line));
});

test('it holds the room of the received disk from the fetch until the imp is created', async () => {
  const killer = buildOperationKiller({ stopAt: 14, moment: 'after-commit' });

  const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const heldAtCut = await ctx.target.diskBudget.readStatus();

  await ctx.target.restartImpd();

  const sent = await sending;
  const moved = await readImpById(ctx.target.db, created.id);

  expect({ pendingBytes: heldAtCut.pendingBytes, sent }).toStrictEqual({
    pendingBytes: 1024 * 1024,
    sent: { ticketId: expect.any(String), phase: 'committed' },
  });

  expect(moved).toMatchObject({ name: 'dev', moveState: null });
});

test('it receives a sleeping imp as sleeping with its memory and a pending trust, and the sender keeps nothing', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');
  const sentMeta = await readSleepMeta(ctx.source.db, created.id);
  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await readImpById(ctx.target.db, created.id);
  const receivedMeta = await readSleepMeta(ctx.target.db, created.id);
  const left = await readImpById(ctx.source.db, created.id);

  expect({ sent, moved, receivedMeta, left }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    moved: expect.objectContaining({
      state: 'sleeping',
      isTrustPending: true,
      moveState: null,
      slot: created.slot,
    }),
    receivedMeta: sentMeta,
    left: undefined,
  });
});

test('it wakes the received imp from its memory on the target', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      cgroups: buildStubCpuCgroups().cgroups,
    },
  });

  await ctx.stockImages();
  await ctx.createSleeping('dev');
  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });
  const after = await readImpByName(ctx.target.db, 'dev');

  expect({ state: woken.state, isTrustPending: after?.isTrustPending }).toStrictEqual({
    state: 'running',
    isTrustPending: false,
  });
});

test('it drops the received memory, its tag, the identity and the slot when the sender aborts a warm move', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  ctx.setOnCall(async (call, forward) => {
    if (call === 'accept') {
      await ctx.sourceApp.client.moves.abort({ name: 'dev' });
    }

    return forward();
  });

  const created = await ctx.createSleeping('dev');

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }).catch(() => {});

  await waitFor(async () => {
    const dropped = await readImpByName(ctx.target.db, 'dev');
    const memory = await readSleepMeta(ctx.target.db, created.id);
    const holds = await ctx.countFetchHolds();

    expect({ dropped, memory, holds }).toStrictEqual({
      dropped: undefined,
      memory: null,
      holds: 0,
    });
  });

  const kept = await readImpById(ctx.source.db, created.id);

  const identity = readVmIdentity(ctx.target.storage.resolveImpPaths(created.id));

  const slots = await listTakenSlots(ctx.target.db, ctx.target.now());

  expect({
    kept: { state: kept?.state, moveState: kept?.moveState },
    identity,
    slots,
  }).toStrictEqual({
    kept: { state: 'sleeping', moveState: null },
    identity: null,
    slots: new Set(),
  });
});

test('it commits a received sleeping imp once, with its memory, when impd restarts as it is settled', async () => {
  const killer = buildOperationKiller({ stopAt: 4, moment: 'before-commit', table: 'imps' });

  const ctx = await setupTest({
    isShared: true,
    target: {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      wrapDatabase: killer.wrap,
    },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  await ctx.target.restartImpd();

  await sending;

  const moved = await readImpById(ctx.target.db, created.id);
  const memory = await readSleepMeta(ctx.target.db, created.id);

  expect({
    state: moved?.state,
    isTrustPending: moved?.isTrustPending,
    hasMemory: memory !== null,
  }).toStrictEqual({
    state: 'sleeping',
    isTrustPending: true,
    hasMemory: true,
  });
});

test('it fetches the system drive that the target lacks with a warm move, and keeps it where the target keeps its drives', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const source = ctx.source.readIdentity();
  const targetDrive = ctx.target.readIdentity().systemDrivePath;
  const sourceBytes = readFileSync(buildSystemDrivePath(ctx.source.dataDir, source.systemDrive));

  rmSync(targetDrive);

  const sent = await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  const moved = await readImpById(ctx.target.db, created.id);

  const targetBytes = readFileSync(targetDrive);

  expect({ sent, state: moved?.state, isSameDrive: targetBytes.equals(sourceBytes) }).toStrictEqual(
    {
      sent: { ticketId: expect.any(String), phase: 'committed' },
      state: 'sleeping',
      isSameDrive: true,
    },
  );
});

test('it refuses a warm move whose system drive does not hash to its sha256, and keeps no drive', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const source = ctx.source.readIdentity();
  const sourceDrive = buildSystemDrivePath(ctx.source.dataDir, source.systemDrive);
  const length = readFileSync(sourceDrive).length;

  // the same length, so only the bytes differ from what the sender approved
  writeFileSync(sourceDrive, 'x'.repeat(length));
  rmSync(ctx.target.readIdentity().systemDrivePath);

  await expect(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
  ).rejects.toThrow();

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);
    const holds = await ctx.countFetchHolds();

    expect({ tickets, holds }).toStrictEqual({ tickets: [], holds: 0 });
  });

  const kept = await readImpById(ctx.source.db, created.id);
  const received = await readImpById(ctx.target.db, created.id);

  const drives = readdirSync(buildSystemDrivesDir(ctx.target.dataDir));

  expect({
    kept: { state: kept?.state, moveState: kept?.moveState },
    received,
    drives,
  }).toStrictEqual({
    kept: { state: 'sleeping', moveState: null },
    received: undefined,
    drives: [],
  });
});

test.each(
  (
    [
      ...['claim', 'fetch', 'check', 'create', 'accept', 'settle', 'done'].map((name) => ({
        kind: MOVE_RECEIVE_KIND,
        name,
      })),
      ...['stage', 'commit', 'release'].map((name) => ({ kind: ARTIFACT_FETCH_KIND, name })),
      ...['disk', 'boot', 'finish'].map((name) => ({ kind: CREATE_KIND, name })),
    ] as const
  ).flatMap((step) =>
    (['before-commit', 'after-commit'] as const).map((moment) => ({ step, moment })),
  ),
)(
  'it finishes a warm move with the memory, link and identity of the imp when impd restarts at the $moment of its $step.kind $step.name step',
  async (row) => {
    const killer = buildOperationKiller({ stopAt: 1, moment: row.moment, step: row.step });

    const ctx = await setupTest({
      isShared: true,
      target: {
        env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
        cgroups: buildStubCpuCgroups().cgroups,
        wrapDatabase: killer.wrap,
      },
    });

    await ctx.stockImages();

    const created = await ctx.createSleeping('dev');
    const sentMeta = await readSleepMeta(ctx.source.db, created.id);

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await killer.stopped;

    await ctx.target.restartImpd();
    await ctx.requireOneOwner('dev');

    const sent = await sending;
    const moved = await readImpById(ctx.target.db, created.id);
    const receivedMeta = await readSleepMeta(ctx.target.db, created.id);
    const link = await readGuestLink(ctx.target.db, created.id);

    const identity = readVmIdentity(ctx.target.storage.resolveImpPaths(created.id));

    expect({ sent, moved, receivedMeta, link, identity }).toStrictEqual({
      sent: { ticketId: expect.any(String), phase: 'committed' },
      moved: expect.objectContaining({
        state: 'sleeping',
        isTrustPending: true,
        moveState: null,
        slot: created.slot,
      }),
      receivedMeta: sentMeta,
      link: expect.any(Object),
      identity: expect.any(Object),
    });

    await ctx.waitForCommitted(created.id);

    await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();

    const bootsBefore = await listColdBoots(ctx.target.db, created.id);
    const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

    // a wake that can't use the memory boots the imp cold, and it is `running` then too
    expect({
      state: woken.state,
      boots: await listColdBoots(ctx.target.db, created.id),
    }).toStrictEqual({ state: 'running', boots: bootsBefore });
  },
);

test.each(
  (
    [
      ...['claim', 'fetch', 'check', 'create', 'accept', 'settle', 'done'].map((name) => ({
        kind: MOVE_RECEIVE_KIND,
        name,
      })),
      ...['stage', 'commit', 'release'].map((name) => ({ kind: ARTIFACT_FETCH_KIND, name })),
      ...['disk', 'boot', 'finish'].map((name) => ({ kind: CREATE_KIND, name })),
    ] as const
  ).flatMap((step) =>
    (['before-commit', 'after-commit'] as const).map((moment) => ({ step, moment })),
  ),
)(
  'it finishes a cold move with the disk of the imp when impd restarts at the $moment of its $step.kind $step.name step',
  async (row) => {
    const killer = buildOperationKiller({ stopAt: 1, moment: row.moment, step: row.step });

    const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

    await ctx.stockImages();

    const created = await ctx.createStopped('dev');

    const sentDisk = Buffer.alloc(1024 ** 2, 7);

    writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, sentDisk);

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await killer.stopped;

    await ctx.target.restartImpd();
    await ctx.requireOneOwner('dev');

    const sent = await sending;
    const moved = await readImpById(ctx.target.db, created.id);

    const disk = readFileSync(ctx.target.storage.resolveImpPaths(created.id).disk);

    expect({ sent, moved, isWhole: disk.equals(sentDisk) }).toStrictEqual({
      sent: { ticketId: expect.any(String), phase: 'committed' },
      moved: expect.objectContaining({ state: 'stopped', moveState: null }),
      isWhole: true,
    });

    await ctx.waitForCommitted(created.id);

    expect(ctx.commits).toStrictEqual(['dev']);

    await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
  },
);

test.each(
  (
    [
      ...['fetch', 'create'].map((name) => ({ kind: MOVE_RECEIVE_KIND, name })),
      ...['stage', 'commit', 'release'].map((name) => ({ kind: ARTIFACT_FETCH_KIND, name })),
      ...['disk', 'boot', 'finish'].map((name) => ({ kind: CREATE_KIND, name })),
    ] as const
  ).flatMap((step) =>
    (['before-commit', 'after-commit'] as const).map((moment) => ({ step, moment })),
  ),
)(
  'it finishes a move between two zfs hosts with the disk of its zfs-stream when impd restarts at the $moment of its $step.kind $step.name step',
  async (row) => {
    const killer = buildOperationKiller({ stopAt: 1, moment: row.moment, step: row.step });
    const sourceZfs = buildStubZfsStorage('tank/a');
    const targetZfs = buildStubZfsStorage('tank/b');

    const ctx = await setupTest({
      source: { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) },
      target: {
        createStorage: (dataDir) => targetZfs.createStorage(dataDir),
        wrapDatabase: killer.wrap,
      },
    });

    await createZfsUbuntuImage(ctx.source);
    await createZfsUbuntuImage(ctx.target);

    const created = await ctx.createStopped('dev');

    const sentDisk = readFileSync(ctx.source.storage.resolveImpPaths(created.id).disk);
    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await killer.stopped;

    await ctx.target.restartImpd();

    const sent = await sending;

    const disk = readFileSync(ctx.target.storage.resolveImpPaths(created.id).disk);

    expect({ sent, isSame: disk.equals(sentDisk) }).toStrictEqual({
      sent: { ticketId: expect.any(String), phase: 'committed' },
      isSame: true,
    });

    await ctx.waitForCommitted(created.id);

    await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();

    expect(
      targetZfs
        .readPool()
        .listDatasets()
        .filter((name) => name.includes('/fetch-')),
    ).toStrictEqual([]);
  },
);

test('it writes the link, identity and memory of a warm move again when impd restarts after its create step made the imp', async () => {
  const killer = buildOperationKiller({ stopAt: 3, moment: 'after-commit', table: 'imps' });

  const ctx = await setupTest({
    isShared: true,
    target: {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      wrapDatabase: killer.wrap,
    },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  const staged = await readImpById(ctx.target.db, created.id);

  const atCut = {
    state: staged?.state,
    link: await readGuestLink(ctx.target.db, created.id),
    memory: await readSleepMeta(ctx.target.db, created.id),
  };

  await ctx.target.restartImpd();

  const sent = await sending;
  const link = await readGuestLink(ctx.target.db, created.id);
  const memory = await readSleepMeta(ctx.target.db, created.id);

  const identity = readVmIdentity(ctx.target.storage.resolveImpPaths(created.id));

  expect(atCut).toStrictEqual({ state: 'stopped', link: null, memory: null });

  expect({ sent, link, memory, identity }).toStrictEqual({
    sent: { ticketId: expect.any(String), phase: 'committed' },
    link: expect.any(Object),
    memory: expect.any(Object),
    identity: expect.any(Object),
  });
});

test('it removes the link, identity, memory and slot of a warm move that fails before its accept', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: MOVE_RECEIVE_KIND, name: 'create' },
  });

  const ctx = await setupTest({
    isShared: true,
    target: {
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
      wrapDatabase: killer.wrap,
    },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  ignoreRejection(
    ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer }),
    'the test reads the outcome of the move from the database',
  );

  await killer.stopped;

  const paths = ctx.target.storage.resolveImpPaths(created.id);

  const atCut = {
    link: await readGuestLink(ctx.target.db, created.id),
    memory: await readSleepMeta(ctx.target.db, created.id),
    identity: readVmIdentity(paths),
    slots: await listTakenSlots(ctx.target.db, ctx.target.now()),
  };

  // the accept then finds no sender it may call, so the move fails before any call reaches it
  await removeTrustedIssuer(ctx.target.db, 'source');

  await ctx.target.restartImpd();

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);
    const holds = await ctx.countFetchHolds();

    expect({ tickets, holds }).toStrictEqual({ tickets: [], holds: 0 });
  });

  const after = {
    imp: await readImpById(ctx.target.db, created.id),
    link: await readGuestLink(ctx.target.db, created.id),
    memory: await readSleepMeta(ctx.target.db, created.id),
    identity: readVmIdentity(paths),
    slots: await listTakenSlots(ctx.target.db, ctx.target.now()),
  };

  expect(atCut).toStrictEqual({
    link: expect.any(Object),
    memory: expect.any(Object),
    identity: expect.any(Object),
    slots: new Set([created.slot]),
  });

  expect(after).toStrictEqual({
    imp: undefined,
    link: null,
    memory: null,
    identity: null,
    slots: new Set(),
  });
});

test.each(
  (['createStopped', 'createSleeping'] as const).flatMap((seed) =>
    (['mark', 'seal', 'open', 'capture', 'publish', 'record'] as const).flatMap((step) =>
      (['before-commit', 'after-commit'] as const).map((moment) => ({
        seed,
        step,
        moment,

        // A ticket recorded before the cut is the receiver's to carry through. Any other leaves the
        // receiver waiting for a set that never comes, until its first-read deadline passes.
        settle: step === 'record' ? ('waitForCommitted' as const) : ('waitForAborted' as const),
        deadlineMs: step === 'record' ? 0 : 2 * 60 * 60 * 1000,
      })),
    ),
  ),
)(
  'it ends the move when impd restarts at the $moment of the sender’s $step step, after $seed',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 1,
      moment: row.moment,
      step: { kind: MOVE_START_KIND, name: row.step },
    });

    const ctx = await setupTest({
      isShared: true,
      target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
      killers: [killer],
    });

    await ctx.stockImages();

    const created = await ctx[row.seed]('dev');

    ignoreRejection(
      ctx.sendMove('dev'),
      'the test reads the outcome of the move from the database',
    );

    await killer.stopped;

    await ctx.restartSender();
    await ctx.requireOneOwner('dev');
    await ctx.source.moves.waitForRecovery();

    ctx.target.advance(row.deadlineMs);

    await ctx[row.settle](created.id);

    await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
  },
);

test('it finishes the move when impd restarts after the outcome of the accept was written, before its reply', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    table: 'move_send_outcomes',
  });

  const ctx = await setupTest({ killers: [killer] });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ignoreRejection(ctx.sendMove('dev'), 'the test reads the outcome of the move from the database');

  await killer.stopped;

  await ctx.restartSender();
  await ctx.requireOneOwner('dev');
  await ctx.waitForCommitted(created.id);

  const ticket = await ctx.readSendTicket(created.id);
  const outcomes = await ctx.readOutcomes();

  expect({ outcomes, outcome: ticket?.outcome, isDone: ticket?.done_at !== null }).toStrictEqual({
    outcomes: [{ outcome: 'moved' }],
    outcome: 'moved',
    isDone: true,
  });

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it commits the ticket on the ask after a restart that cut the accept, and again after a restart that cut the ask', async () => {
  const accepted = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    table: 'move_send_outcomes',
  });

  const asked = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    table: 'move_send_tickets',
  });

  const ctx = await setupTest({ killers: [accepted, asked] });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ignoreRejection(ctx.sendMove('dev'), 'the test reads the outcome of the move from the database');

  await accepted.stopped;

  await ctx.restartSender();
  await ctx.requireOneOwner('dev');

  await asked.stopped;

  const atAsk = await ctx.readSendTicket(created.id);

  await ctx.restartSender();
  await ctx.requireOneOwner('dev');
  await ctx.waitForCommitted(created.id);

  const ticket = await ctx.readSendTicket(created.id);

  expect({
    phaseAtAsk: atAsk?.phase,
    phase: ticket?.phase,
    outcome: ticket?.outcome,
  }).toStrictEqual({ phaseAtAsk: 'committed', phase: 'committed', outcome: 'moved' });

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it frees the imp and drops the copy when impd restarts after the outcome of an abort was written, before its reply', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    table: 'move_send_outcomes',
  });

  const ctx = await setupTest({ killers: [killer] });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ctx.updateOpenedTicket({ name: 'renamed' });

  ignoreRejection(ctx.sendMove('dev'), 'the test reads the outcome of the move from the database');

  await killer.stopped;

  const atDeath = await readImpById(ctx.source.db, created.id);

  await ctx.restartSender();
  await ctx.requireOneOwner('dev');
  await ctx.waitForAborted(created.id);

  const outcomes = await ctx.readOutcomes();

  expect({ markAtDeath: atDeath?.moveState, outcomes }).toStrictEqual({
    markAtDeath: null,
    outcomes: [{ outcome: 'aborted' }],
  });

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test.each([
  {
    at: 'the mark of the done',
    stopAt: 2,
    moment: 'after-commit',
    atDeath: { isImpGone: false, isDone: false },
  },
  {
    at: 'the finish of the done',
    stopAt: 3,
    moment: 'before-commit',
    atDeath: { isImpGone: true, isDone: false },
  },
  {
    at: 'the reply to the done',
    stopAt: 3,
    moment: 'after-commit',
    atDeath: { isImpGone: true, isDone: true },
  },
] as const)('it removes the imp of the sender once when impd restarts at $at', async (row) => {
  const accepted = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    table: 'move_send_outcomes',
  });

  // the first write of the next impd is the ask's, then the done's mark, then its finish
  const done = buildOperationKiller({
    stopAt: row.stopAt,
    moment: row.moment,
    table: 'move_send_tickets',
  });

  const ctx = await setupTest({ killers: [accepted, done] });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ignoreRejection(ctx.sendMove('dev'), 'the test reads the outcome of the move from the database');

  await accepted.stopped;

  await ctx.restartSender();
  await ctx.requireOneOwner('dev');

  await done.stopped;

  const impAtDeath = await readImpById(ctx.source.db, created.id);
  const ticketAtDeath = await ctx.readSendTicket(created.id);

  // the receiver is restarted too, as its wait before it calls the done again takes a minute
  await ctx.restartSender();
  await ctx.requireOneOwner('dev');
  await ctx.source.moves.waitForRecovery();
  await ctx.target.restartImpd();
  await ctx.requireOneOwner('dev');
  await ctx.waitForCommitted(created.id);

  const ticket = await ctx.readSendTicket(created.id);

  expect({
    atDeath: { isImpGone: impAtDeath === undefined, isDone: ticketAtDeath?.done_at !== null },
    outcome: ticket?.outcome,
    isDone: ticket?.done_at !== null,
  }).toStrictEqual({ atDeath: row.atDeath, outcome: 'moved', isDone: true });

  expect(ctx.commits).toStrictEqual(['dev']);

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test.each([
  { lost: 'index', settle: 'waitForCommitted', outcome: 'moved' },
  { lost: 'blob:0', settle: 'waitForAborted', outcome: 'aborted' },
  { lost: 'blob:1', settle: 'waitForAborted', outcome: 'aborted' },
  { lost: 'blob:2', settle: 'waitForAborted', outcome: 'aborted' },
  { lost: 'accept', settle: 'waitForCommitted', outcome: 'moved' },
] as const)(
  'it ends the move with one outcome, $outcome, when the last reply of its $lost call is lost once',
  async (row) => {
    const ctx = await setupTest();

    await ctx.stockImages();

    const created = await ctx.createStopped('dev');

    ctx.dropRepliesOnce(row.lost);

    await ctx.sendMove('dev');
    await ctx[row.settle](created.id);

    const outcomes = await ctx.readOutcomes();

    expect(outcomes).toStrictEqual([{ outcome: row.outcome }]);

    await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
  },
);

test('it ends the move with one outcome when the last reply of its ask is lost after the reply of the accept was', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ctx.dropRepliesOnce('accept', 'ask');

  await ctx.sendMove('dev');
  await ctx.waitForCommitted(created.id);

  const outcomes = await ctx.readOutcomes();

  expect({ outcomes, senderCalls: ctx.readSenderCalls() }).toStrictEqual({
    outcomes: [{ outcome: 'moved' }],
    senderCalls: ['accept', 'ask', 'ask', 'done'],
  });

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it frees the imp with one outcome when the last reply of its abort is lost once', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ctx.updateOpenedTicket({ name: 'renamed' });
  ctx.dropRepliesOnce('abort');

  await ctx.sendMove('dev');
  await ctx.waitForAborted(created.id);

  const outcomes = await ctx.readOutcomes();

  expect(outcomes).toStrictEqual([{ outcome: 'aborted' }]);

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it removes the imp of the sender once when the last reply of its done is lost and the receiver restarts', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ctx.dropRepliesOnce('done');

  await ctx.sendMove('dev');

  // the receiver calls the done again a minute later, which a restart brings forward
  await ctx.target.restartImpd();
  await ctx.requireOneOwner('dev');
  await ctx.waitForCommitted(created.id);

  const outcomes = await ctx.readOutcomes();

  expect({ outcomes, dones: ctx.calls.filter((call) => call === 'done') }).toStrictEqual({
    outcomes: [{ outcome: 'moved' }],
    dones: ['done', 'done'],
  });

  expect(ctx.commits).toStrictEqual(['dev']);

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it leaves the imp runnable on the sender alone when the last reply of the open is lost, and the receiver drops its ticket at its deadline', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const state = { isDropped: false };

  ctx.setOnOpen(async (path, forward) => {
    const response = await forward();

    if (path === '/move/open' && !state.isDropped) {
      state.isDropped = true;
      throw new Error('the reply was lost');
    }

    return response;
  });

  const sent = await ctx.sendMove('dev');

  // the sender recorded no ticket, so the receiver waits for a set until its deadline passes
  ctx.target.advance(2 * 60 * 60 * 1000);

  await ctx.waitForAborted(created.id);

  // the receiver's claim polls for the set, and fails at its next poll once the ticket is gone
  const receives = await waitFor(async () => {
    const open = await readOpenOperations(ctx.target.db, { kind: MOVE_RECEIVE_KIND });

    expect(open).toStrictEqual([]);

    return open;
  });

  const starts = await readOperationsOfKind(ctx.source.db, MOVE_START_KIND);
  const onSource = await readImpById(ctx.source.db, created.id);
  const onTarget = await readImpByName(ctx.target.db, 'dev');
  const tickets = await listMoveTickets(ctx.target.db);
  const holds = await ctx.countFetchHolds();
  const room = await ctx.target.diskBudget.readStatus();

  // with no send ticket, the sender has no outcome to record
  const outcomes = await ctx.readOutcomes();

  expect({
    sent: sent.map((settled) => settled.status),
    starts: starts.map((start) => ({ state: start.state, ending: start.ending })),
    sender: { state: onSource?.state, mark: onSource?.moveState },
    receiver: {
      imp: onTarget,
      tickets,
      receives,
      holds,
      roomBytes: room.pendingBytes,
    },
    outcomes,
  }).toStrictEqual({
    sent: ['rejected'],
    starts: [{ state: 'failed', ending: 'failed' }],
    sender: { state: 'stopped', mark: null },
    receiver: { imp: undefined, tickets: [], receives: [], holds: 0, roomBytes: 0 },
    outcomes: [],
  });

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it records one outcome when an accept reaches the sender only after the receiver restarted and asked', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  const held = Promise.withResolvers<() => Promise<Response>>();
  const state = { isHeld: false };

  ctx.setOnCall((call, forward) => {
    if (call === 'accept' && !state.isHeld) {
      state.isHeld = true;

      // the first accept stays on the way, and no reply of it will find the receiver that sent it
      held.resolve(forward);

      return new Promise<Response>(() => {});
    }

    return forward();
  });

  const sending = ctx.sendMove('dev');

  const releaseAccept = await held.promise;

  await ctx.target.restartImpd();
  await ctx.requireOneOwner('dev');

  await waitFor(() => {
    expect(ctx.calls).toContain('ask');
  });

  const delayed = await releaseAccept();

  await sending;

  await ctx.waitForCommitted(created.id);

  const outcomes = await ctx.readOutcomes();
  const ticket = await ctx.readSendTicket(created.id);

  expect({ delayed: delayed.status, outcomes, outcome: ticket?.outcome }).toStrictEqual({
    delayed: 200,
    outcomes: [{ outcome: 'moved' }],
    outcome: 'moved',
  });

  expect(ctx.commits).toStrictEqual(['dev']);

  await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
});

test('it reports the ticket and the sender of the staged imp in the status of its imp on the receiver', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const parked = ctx.parkFirst('accept');

  await ctx.createStopped('dev');

  ignoreRejection(ctx.sendMove('dev'), 'the move stays parked while the test reads its status');

  await parked;

  const status = await ctx.targetApp.client.moves.status({ name: 'dev' });
  const [ticket] = await listMoveTickets(ctx.target.db);

  invariant(ticket !== undefined, 'the receiver holds no ticket');

  expect({ state: status.state, receive: status.receive, set: status.set }).toStrictEqual({
    state: 'receiving',
    receive: { ticketId: ticket?.id ?? '', peer: ctx.sourceIssuer },
    set: undefined,
  });
});

test.each([
  ['an xfs host to an xfs host', 'xfs', 'xfs'],
  ['a zfs host to a zfs host', 'zfs', 'zfs'],
  ['a zfs host to an xfs host', 'zfs', 'xfs'],
  ['an xfs host to a zfs host', 'xfs', 'zfs'],
] as const)(
  'it moves an imp from %s with its checkpoints in order, each with the disk it had',
  async (_label, from, to) => {
    const sourceZfs = buildStubZfsStorage('tank/a');
    const targetZfs = buildStubZfsStorage('tank/b');

    const ctx = await setupTest({
      source:
        from === 'zfs' ? { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) } : {},
      target: to === 'zfs' ? { createStorage: (dataDir) => targetZfs.createStorage(dataDir) } : {},
    });

    await (from === 'zfs' ? createZfsUbuntuImage(ctx.source) : createUbuntuImage(ctx.source));
    await (to === 'zfs' ? createZfsUbuntuImage(ctx.target) : createUbuntuImage(ctx.target));

    const created = await ctx.createStopped('dev', 2);

    const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

    writeFileSync(disk, Buffer.alloc(2 * 1024 ** 2, 1));

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

    writeFileSync(disk, Buffer.concat([Buffer.alloc(1024 ** 2), Buffer.alloc(1024 ** 2, 2)]));

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

    writeFileSync(disk, Buffer.alloc(2 * 1024 ** 2, 3));

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

    const sentCheckpoints = await ctx.readCheckpointDisks('source', created.id);

    await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
    await ctx.waitForCommitted(created.id);

    const received = await ctx.readCheckpointDisks('target', created.id);

    expect(received).toStrictEqual(sentCheckpoints);
  },
);

test.each([
  {
    case: 'counts more checkpoints than its header lists',
    fields: { checkpoints: 3 },
    reason: 'the header lists 2 checkpoints, and the ticket counts 3',
  },
  {
    case: 'allows a shorter checkpoint disk than its header lists',
    fields: { max_checkpoint_disk_bytes: 4096 },
    reason: "a checkpoint's disk takes 1048576 bytes, over the 4096 that the ticket allows",
  },
])(
  'it refuses a set whose ticket $case before it reads a blob, and leaves the imp on the sender',
  async (row) => {
    const logs = captureImpdLogs();

    const ctx = await setupTest();

    await ctx.stockImages();

    const created = await ctx.createStopped('dev');

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });
    await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

    ctx.updateOpenedTicket(row.fields);

    await ctx.sendMove('dev');
    await ctx.waitForAborted(created.id);

    expect({
      blobs: ctx.calls.filter((call) => call === 'blob'),
      checkpoints: await ctx.readCheckpointDisks('source', created.id),
    }).toStrictEqual({ blobs: [], checkpoints: [expect.anything(), expect.anything()] });

    expect(logs).toSatisfyAny((line: string) => line.includes(row.reason));
  },
);

test('it refuses a set whose index lists another checkpoint once its header was checked, before it reads a blob', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  // The claim reads the set's index first, and the check of its header second. The sender signs
  // each answer, so its own index changes after that: every later read lists one more checkpoint.
  const reads = { count: 0 };

  ctx.setOnCall(async (call, forward) => {
    const response = await forward();

    if (call !== 'index' || response.status !== 200) {
      return response;
    }

    reads.count += 1;

    if (reads.count === 2) {
      const rows = await runSql(ctx.source.db, 'SELECT name, index_json FROM set_indexes');

      const [stored] = z.array(z.object({ name: z.string(), index_json: z.string() })).parse(rows);

      invariant(stored !== undefined, 'the set is stored');

      const index = OciIndexSchema.parse(JSON.parse(stored.index_json));

      const header = z
        .looseObject({ checkpoints: z.array(z.unknown()) })
        .parse(JSON.parse(index.annotations[MOVE_HEADER_ANNOTATION] ?? '{}'));

      const changed = { ...header, checkpoints: [...header.checkpoints, ...header.checkpoints] };

      const annotations = {
        ...index.annotations,
        [MOVE_HEADER_ANNOTATION]: JSON.stringify(changed),
      };

      const text = JSON.stringify({ ...index, annotations });

      await runSql(
        ctx.source.db,
        'UPDATE set_indexes SET index_json = ?, digest = ? WHERE name = ?',
        [text, toSha256Digest(text), stored.name],
      );
    }

    return response;
  });

  await ctx.sendMove('dev');
  await ctx.waitForAborted(created.id);

  expect(ctx.calls.filter((call) => call === 'blob')).toStrictEqual([]);
  expect(logs).toSatisfyAny((line: string) => line.includes('is not the index'));
});

test('it refuses a set whose checkpoints declare more bytes than its ticket allows before it stages them', async () => {
  const logs = captureImpdLogs();

  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  ctx.updateOpenedTicket({ checkpoint_bytes: 100 });

  await ctx.sendMove('dev');
  await ctx.waitForAborted(created.id);

  const staged = await runSql(
    ctx.target.db,
    "SELECT kind FROM artifacts WHERE kind IN ('move-disk', 'checkpoint-history')",
  );

  expect(staged).toStrictEqual([]);

  expect(logs).toSatisfyAny((line: string) =>
    line.includes('bytes of checkpoints, over the 100 that the fetch allows'),
  );
});

test('it leaves the pinned checkpoint of an earlier life of the imp kept when the imp moves back with its checkpoints', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  const pinned = await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'kept' });

  await ctx.sourceApp.client.checkpoints.pin({ name: 'dev', checkpoint: pinned.id });
  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const received = await ctx.targetApp.client.checkpoints.listDetails({ name: created.id });

  await ctx.targetApp.client.moves.send({ name: 'dev', to: ctx.sourceIssuer });

  await waitFor(async () => {
    const back = await readImpById(ctx.source.db, created.id);

    expect(back?.moveState).toBeNull();
  });

  const kept = await ctx.sourceApp.client.checkpoints.listKept();
  const held = await ctx.readCheckpointDisks('source', created.id);

  expect({
    received: received.map((checkpoint) => ({
      id: checkpoint.id,
      label: checkpoint.label,
      pinned: checkpoint.pinned,
    })),
    kept: kept.map((checkpoint) => checkpoint.id),
    held: held.map((checkpoint) => checkpoint.label),
  }).toStrictEqual({
    received: [{ id: expect.not.toBeOneOf([pinned.id]), label: 'kept', pinned: false }],
    kept: [pinned.id],
    held: ['kept'],
  });
});

test('it removes the staged imp after a restart when undoing a failed replay exhausts the retries, and leaves no working disk', async () => {
  const logs = captureImpdLogs();
  const failures = { isReplayFailed: false, removals: 0, starts: 0 };

  const ctx = await setupTest({
    target: {
      createStorage: (dataDir) => {
        failures.starts += 1;

        const isFirstStart = failures.starts === 1;

        const backend = createXfsBackend({
          run: runCommand,
          now: Date.now,
          dataDir,
          cloneFile: (source, target) => {
            copyFileSync(source, target);

            return Promise.resolve();
          },
        });

        return {
          ...backend,

          // Fail the delta read and every removal attempt before the restart.
          openPart: (key, part) => {
            if (part.startsWith('delta-') && !failures.isReplayFailed) {
              failures.isReplayFailed = true;

              return Promise.reject(new Error('the delta is unreadable'));
            }

            return backend.openPart(key, part);
          },
          removeImpDisk: (impId, checkpoints) => {
            if (!impId.startsWith('replay-') && isFirstStart) {
              failures.removals += 1;

              return Promise.reject(new Error('the disk is busy'));
            }

            return backend.removeImpDisk(impId, checkpoints);
          },
        };
      },
    },
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  ignoreRejection(ctx.sendMove('dev'), 'the test reads the outcome of the move from the database');

  await waitFor(() => {
    expect(logs).toSatisfyAny((line: string) => line.includes('parked: disk: the disk is busy'));

    const parked = ctx.target.impd.governed.operations.listParked();

    expect(parked.map((entry) => entry.kind).toSorted()).toStrictEqual(
      ['imp.remove', MOVE_RECEIVE_KIND].toSorted(),
    );
  });

  const staged = await readImpById(ctx.target.db, created.id);

  expect(staged).toMatchObject({ moveState: 'receiving' });

  await ctx.target.restartImpd();
  await ctx.waitForAborted(created.id);

  const removals = await readOperationsOfKind(ctx.target.db, 'imp.remove');

  expect(removals).toMatchObject([{ targetId: created.id, state: 'succeeded' }]);

  const imps = readdirSync(dirname(ctx.target.storage.resolveImpPaths(created.id).directory));

  expect({
    failedRemovals: failures.removals,
    staged: await readImpById(ctx.target.db, created.id),
    disks: imps.filter((name) => name.startsWith('replay-') || name === created.id),
  }).toStrictEqual({ failedRemovals: 3, staged: undefined, disks: [] });
});

test('it removes the working disk of a replay whose own removal of it failed, when the move aborts', async () => {
  const failures = { isRemovalFailed: false };

  const ctx = await setupTest({
    target: {
      createStorage: (dataDir) => {
        const backend = createXfsBackend({
          run: runCommand,
          now: Date.now,
          dataDir,
          cloneFile: (source, target) => {
            copyFileSync(source, target);

            return Promise.resolve();
          },
        });

        const replays = { removals: 0 };

        return {
          ...backend,

          // the replay removes its working disk once before it makes it, and fails the next time
          removeImpDisk: (impId, checkpoints) => {
            if (impId.startsWith('replay-')) {
              replays.removals += 1;

              if (replays.removals === 2 && !failures.isRemovalFailed) {
                failures.isRemovalFailed = true;

                return Promise.reject(new Error('the disk is busy'));
              }
            }

            return backend.removeImpDisk(impId, checkpoints);
          },
        };
      },
    },
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });
  await ctx.sendMove('dev');
  await ctx.waitForAborted(created.id);

  const imps = readdirSync(dirname(ctx.target.storage.resolveImpPaths(created.id).directory));

  expect({
    isRemovalFailed: failures.isRemovalFailed,
    disks: imps.filter((name) => name.startsWith('replay-')),
  }).toStrictEqual({ isRemovalFailed: true, disks: [] });
});

test('it aborts a move whose set names more artifacts than the bounded fetch limit of the target', async () => {
  const ctx = await setupTest({ target: { boundaries: { moves: { maxBoundedManifests: 1 } } } });

  await ctx.stockImages();
  await ctx.createStopped('dev');
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await expect(sending).rejects.toThrow(/the move was aborted/v);
});

test.each([
  { action: 'stop', needed: [] },
  { action: 'sleep', needed: ['sleep'] },
] as const)(
  "it keeps no file that the arrived imp doesn't need, once the checkpoint that it had before its $action is deleted",
  async (row) => {
    const ctx = await setupTest({
      isShared: true,
      target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
    });

    await ctx.stockImages();

    const created = await createReadyImp(ctx.sourceApp.client, { name: 'dev', image: 'ubuntu' });

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });
    await ctx.sourceApp.client.imps[row.action]({ name: 'dev' });
    await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
    await ctx.waitForCommitted(created.id);
    await ctx.target.client.checkpoints.remove({ name: 'dev', checkpoint: 'one' });

    // every file that is left has a holder
    await ctx.requireSettled('dev');

    const stored = await ctx.target.storage.readArtifactKeys('');
    const artifacts = await ctx.target.db.selectFrom('artifacts').selectAll().execute();

    const kept = artifacts.filter((artifact) => stored.includes(artifact.storage_key));

    expect({ kinds: kept.map((artifact) => artifact.kind), files: stored.length }).toStrictEqual({
      kinds: [...row.needed],
      files: row.needed.length,
    });
  },
);

test('it moves a sleeping imp with its memory and its checkpoints', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.stockImages();

  const created = await ctx.createSleeping('dev');

  const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

  writeFileSync(disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  writeFileSync(disk, Buffer.alloc(1024 ** 2, 2));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const sentMemory = await readSleepMeta(ctx.source.db, created.id);
  const sentCheckpoints = await ctx.readCheckpointDisks('source', created.id);

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const moved = await readImpById(ctx.target.db, created.id);

  expect({
    state: moved?.state,
    memory: await readSleepMeta(ctx.target.db, created.id),
    checkpoints: await ctx.readCheckpointDisks('target', created.id),
  }).toStrictEqual({ state: 'sleeping', memory: sentMemory, checkpoints: sentCheckpoints });
});

test.each([{ moment: 'before-commit' }, { moment: 'after-commit' }] as const)(
  'it finishes a warm move with the memory and every checkpoint when impd restarts at the $moment of its replay step',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 1,
      moment: row.moment,
      step: { kind: MOVE_RECEIVE_KIND, name: 'replay' },
    });

    const ctx = await setupTest({
      isShared: true,
      isGrantsKept: true,
      target: {
        env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
        cgroups: buildStubCpuCgroups().cgroups,
        wrapDatabase: killer.wrap,
      },
    });

    await ctx.stockImages();

    const created = await ctx.createSleeping('dev');

    writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });
    await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

    const sentMemory = await readSleepMeta(ctx.source.db, created.id);
    const sentCheckpoints = await ctx.readCheckpointDisks('source', created.id);

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await killer.stopped;

    await ctx.target.restartImpd();

    await sending;

    await ctx.waitForCommitted(created.id);

    const moved = await readImpById(ctx.target.db, created.id);

    expect({
      state: moved?.state,
      memory: await readSleepMeta(ctx.target.db, created.id),
      checkpoints: await ctx.readCheckpointDisks('target', created.id),
    }).toStrictEqual({ state: 'sleeping', memory: sentMemory, checkpoints: sentCheckpoints });

    await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();

    const bootsBefore = await listColdBoots(ctx.target.db, created.id);
    const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

    // a wake that can't use the memory boots the imp cold, and it is `running` then too
    expect({
      state: woken.state,
      boots: await listColdBoots(ctx.target.db, created.id),
    }).toStrictEqual({ state: 'running', boots: bootsBefore });
  },
);

test('it moves an imp with more checkpoints than the 2 artifacts that a bounded fetch takes', async () => {
  const ctx = await setupTest({ target: { boundaries: { moves: { maxBoundedManifests: 2 } } } });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  for (let count = 0; count < 4; count += 1) {
    await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });
  }

  await ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const received = await ctx.readCheckpointDisks('target', created.id);

  expect(received).toBeArrayOfSize(4);
});

test.each(
  (['fetch', 'create', 'replay'] as const).flatMap((name) =>
    (['before-commit', 'after-commit'] as const).map((moment) => ({ name, moment })),
  ),
)(
  'it finishes the move with every checkpoint and one owner when impd restarts at the $moment of its $name step',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 1,
      moment: row.moment,
      step: { kind: MOVE_RECEIVE_KIND, name: row.name },
    });

    const ctx = await setupTest({ isGrantsKept: true, target: { wrapDatabase: killer.wrap } });

    await ctx.stockImages();

    const created = await ctx.createStopped('dev');

    const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

    writeFileSync(disk, Buffer.alloc(1024 ** 2, 1));

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

    writeFileSync(disk, Buffer.alloc(1024 ** 2, 2));

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

    const sentCheckpoints = await ctx.readCheckpointDisks('source', created.id);

    const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

    await killer.stopped;

    const heldAtCut = await ctx.countFetchHolds();

    await ctx.target.restartImpd();

    await sending;

    await ctx.waitForCommitted(created.id);

    const received = await ctx.readCheckpointDisks('target', created.id);

    expect({
      received,
      hadFetchHolds: heldAtCut > 0,
      fetchHolds: await ctx.countFetchHolds(),
    }).toStrictEqual({
      received: sentCheckpoints,
      hadFetchHolds: row.name !== 'replay' || row.moment === 'before-commit',
      fetchHolds: 0,
    });

    await expect(ctx.requireSettled('dev')).resolves.toBeUndefined();
  },
);

test('it moves each checkpoint with the identity held before and after the first reset', async () => {
  const ctx = await setupTest();

  await ctx.stockImages();

  const image = await ctx.source.images.resolveImage('ubuntu');

  const created = await ctx.source.imps.createImp({
    name: 'birch',
    image,
    diskMib: 1,
    start: false,
    isIdentityResetPending: true,
  });

  await ctx.sourceApp.client.checkpoints.create({ name: 'birch', label: 'early' });
  await ctx.sourceApp.client.imps.start({ name: 'birch' });
  await ctx.sourceApp.client.imps.stop({ name: 'birch' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'birch', label: 'late' });
  await ctx.sourceApp.client.moves.send({ name: 'birch', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const received = await listCheckpoints(ctx.target.db, created.id);

  expect(
    Object.fromEntries(received.map((checkpoint) => [checkpoint.label, checkpoint.identity])),
  ).toStrictEqual({
    early: { origin: created.id, wasPending: true },
    late: { origin: created.id, wasPending: false },
  });
});

test('it brings more checkpoints than the budget allows along in a move', async () => {
  const ctx = await setupTest({ target: { env: { IMP_CHECKPOINT_MAX_COUNT: '1' } } });

  await ctx.stockImages();

  const image = await ctx.source.images.resolveImage('ubuntu');

  const created = await ctx.source.imps.createImp({
    name: 'birch',
    image,
    diskMib: 1,
    start: false,
  });

  await ctx.sourceApp.client.checkpoints.create({ name: 'birch', label: 'first' });

  ctx.source.advance(1000);

  await ctx.sourceApp.client.checkpoints.create({ name: 'birch', label: 'sleep' });

  ctx.source.advance(1000);

  await ctx.sourceApp.client.checkpoints.create({ name: 'birch' });
  await ctx.sourceApp.client.moves.send({ name: 'birch', to: ctx.targetIssuer });
  await ctx.waitForCommitted(created.id);

  const received = await ctx.targetApp.client.checkpoints.list({ name: 'birch' });

  expect(received.map((checkpoint) => checkpoint.label)).toStrictEqual([
    undefined,
    'sleep',
    'first',
  ]);

  await expect(ctx.targetApp.client.checkpoints.create({ name: 'birch' })).rejects.toMatchObject({
    code: 'CHECKPOINT_BUDGET_EXCEEDED',
  });
});

test('it finishes the move with every checkpoint when impd restarts before the replay commits and retention runs before it resumes', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'before-commit',
    step: { kind: MOVE_RECEIVE_KIND, name: 'replay' },
  });

  const plain: { db: ImpDatabase | null } = { db: null };

  const ctx = await setupTest({
    target: {
      wrapDatabase: (db) => {
        plain.db = db;

        return killer.wrap(db);
      },
    },
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const sentCheckpoints = await ctx.readCheckpointDisks('source', created.id);

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  invariant(plain.db !== null, 'the target opened its database');

  await runArtifactRetention({ db: plain.db, storage: ctx.target.storage });

  await ctx.target.restartImpd();

  await sending;

  await ctx.waitForCommitted(created.id);

  const received = await ctx.readCheckpointDisks('target', created.id);

  expect(received).toStrictEqual(sentCheckpoints);
});

test('it replays the checkpoints after a restart past the fetch, with room for their replay but not for their deltas twice', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: MOVE_RECEIVE_KIND, name: 'create' },
  });

  const ctx = await setupTest({
    target: { wrapDatabase: killer.wrap, env: { IMP_DISK_RESERVE_GIB: '1' } },
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const sentCheckpoints = await ctx.readCheckpointDisks('source', created.id);

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await killer.stopped;

  // The delta of 1 MiB of data and its record header counts as 2 MiB. The fetched delta sits on
  // disk already, so 3 MiB above the reserve holds its replay, and not the 4 MiB of two deltas.
  ctx.target.diskUsage.availableBytes = 1024 ** 3 + 3 * 1024 ** 2;

  await ctx.target.restartImpd();

  await sending;

  await ctx.waitForCommitted(created.id);

  const received = await ctx.readCheckpointDisks('target', created.id);

  expect(received).toStrictEqual(sentCheckpoints);
});

test('it resumes a fetched move without checkpoints when the receiving copy rule is silent', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    step: { kind: MOVE_RECEIVE_KIND, name: 'create' },
  });

  const ctx = await setupTest({ target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();

  const created = await ctx.createStopped('quarry');

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 7));

  await ctx.sourceApp.client.checkpoints.create({ name: 'quarry', label: 'before-cut' });

  const sending = ctx.sourceApp.client.moves.send({ name: 'quarry', to: ctx.targetIssuer });

  await killer.stopped;

  const held = await ctx.countFetchHolds();

  const rule = checkpointsCopyPart.rules.same;

  onTestFinished(() => {
    Object.defineProperty(checkpointsCopyPart.rules, 'same', { value: rule });
  });

  Object.defineProperty(checkpointsCopyPart.rules, 'same', { value: 'silent' });

  await ctx.target.restartImpd();

  await sending;

  await ctx.waitForCommitted(created.id);

  expect({
    hadFetchHolds: held > 0,
    checkpoints: await ctx.readCheckpointDisks('target', created.id),
    fetchHolds: await ctx.countFetchHolds(),
  }).toStrictEqual({ hadFetchHolds: true, checkpoints: [], fetchHolds: 0 });
});

test('it replays the checkpoints after a restart that cut a replay, with room for their replay once its working disk is gone', async () => {
  const stalled = Promise.withResolvers<void>();
  const stall = { isStalled: false };

  // the host's free bytes, less those of a working disk left at `leftover`
  const room = { availableBytes: 1024 ** 4, leftover: '' };

  const ctx = await setupTest({
    target: {
      env: { IMP_DISK_RESERVE_GIB: '1' },
      createStorage: (dataDir) => {
        const backend = createXfsBackend({
          run: runCommand,
          now: Date.now,
          dataDir,
          cloneFile: (source, target) => {
            copyFileSync(source, target);

            return Promise.resolve();
          },
        });

        return {
          ...backend,

          // the first replay's read of its first delta never ends, as a process cut there
          openPart: (key, part) => {
            if (part.startsWith('delta-') && !stall.isStalled) {
              stall.isStalled = true;

              stalled.resolve();

              return new Promise<string>(() => {});
            }

            return backend.openPart(key, part);
          },
        };
      },
      boundaries: {
        readDiskSpace: () => {
          const leftoverBytes = existsSync(room.leftover) ? statSync(room.leftover).size : 0;

          return Promise.resolve({
            usedBytes: 0,
            availableBytes: room.availableBytes - leftoverBytes,
          });
        },
      },
    },
  });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const sentCheckpoints = await ctx.readCheckpointDisks('source', created.id);

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await stalled.promise;

  const imps = readdirSync(dirname(ctx.target.storage.resolveImpPaths(created.id).directory));
  const workingId = imps.find((name) => name.startsWith('replay-'));

  invariant(workingId !== undefined, 'the cut replay made its working disk');

  room.leftover = ctx.target.storage.resolveImpPaths(workingId).disk;

  writeFileSync(room.leftover, Buffer.alloc(2 * 1024 ** 2, 1));

  // The replay holds 2 MiB for the delta of 1 MiB of data and its record header. The left working
  // disk takes 2 MiB of the 3 MiB above the reserve until the replay removes it.
  room.availableBytes = 1024 ** 3 + 3 * 1024 ** 2;

  await ctx.target.restartImpd();

  await sending;

  await ctx.waitForCommitted(created.id);

  const received = await ctx.readCheckpointDisks('target', created.id);

  expect({ received, isLeftoverGone: !existsSync(room.leftover) }).toStrictEqual({
    received: sentCheckpoints,
    isLeftoverGone: true,
  });
});

test.each(['dev', 'api--dev'])(
  'it keeps a move on its sender when the receiver reserves the API label %s',
  async (label) => {
    const ctx = await setupTest({
      target: {
        env: {
          IMP_DOMAIN: 'imp.test',
          IMP_API_HOST: `${label}.imp.test`,
          IMP_DNS_PROVIDER: 'challtestsrv',
          IMP_DNS_API_URL: 'http://127.0.0.1:1',
          IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
          IMP_E2E: '1',
        },
      },
    });

    await ctx.stockImages();

    const imp = await ctx.createStopped('dev');

    await seedServicePort(ctx.source.db, imp.id, { service: 'api', port: 8080 });

    const logs = captureImpdLogs();

    await ctx.sendMove('dev');
    await ctx.waitForAborted(imp.id);

    expect(logs).toContainEqual(expect.stringContaining(`${label}.imp.test serves impd's API`));
  },
);

test.each(released.releases)('it reads the move header written by $tag', (row) => {
  const parsed = parseSetHeader(
    { [MOVE_HEADER_ANNOTATION]: JSON.stringify(released.headers[row.header]) },
    false,
  );

  invariant('header' in parsed);

  const copy = parseCopy('same', { header: parsed.header });

  invariant(!('kind' in copy));

  expect(copy.toJson()).toStrictEqual({
    version: 1,
    path: 'same',
    definition: {
      name: 'marble',
      imageDigest: `sha256:${'a'.repeat(64)}`,
      imageName: 'isotope',
      project: 'lab',
      labels: { role: 'render' },
      owner: { iss: 'https://issuer.invalid', sub: 'subject-7' },
      vcpus: 3,
      memoryMib: 768,
      maxMemoryMib: 1536,
      cpuLimit: 1.75,
      cpuWeight: 321,
      diskBytes: 4_294_967_296,
      httpPort: 8765,
      servicePorts: row.ports,
      needsNewIdentity: true,
      needsDiskGrow: true,
      isBackedUp: false,
      coldBoots: [],
    },
    parts: {
      grants: { grants: row.grants, filteredGrants: [], scopedGrants: [] },
      checkpoints: { list: [{ label: 'seed', files: null }], pins: 0 },
      'network-policy': { mode: 'none', allow: [], networks: [] },
      leases: 0,
    },
    left: [],
  });
});

test('it reports the leases named in an older move header without carrying them', () => {
  const [stored] = released.headers;

  invariant(stored);

  const lease = {
    principal: 'root',
    label: 'build',
    display: 'root',
    remainingMs: 60_000,
    createdAt: 0,
  };

  const header = { ...stored, imp: { ...stored.imp, leases: [lease] } };
  const parsed = parseSetHeader({ [MOVE_HEADER_ANNOTATION]: JSON.stringify(header) }, false);

  invariant('header' in parsed);

  const copy = parseCopy('same', { header: parsed.header });

  invariant(!('kind' in copy));

  expect({ leases: copy.parts.leases, left: copy.left }).toStrictEqual({
    leases: 0,
    left: [{ what: 'leases', why: '1 lease(s) stay on their host.' }],
  });
});

test('it binds the receiving ticket to the imp in the first commit that stages the copy', async () => {
  const killer = buildOperationKiller({ stopAt: 1, moment: 'after-commit', table: 'imps' });

  const ctx = await setupTest({ target: { wrapDatabase: killer.wrap } });

  await ctx.stockImages();

  const created = await ctx.createStopped('dev');

  ignoreRejection(ctx.sendMove('dev'), 'the test stops the receiver at the staging commit');

  await killer.stopped;

  const staged = await readImpById(ctx.target.db, created.id);
  const [ticket] = await listMoveTickets(ctx.target.db);

  expect([staged?.moveState, staged?.moveTicketId, ticket?.imp_id]).toStrictEqual([
    'receiving',
    ticket?.id,
    created.id,
  ]);
});
