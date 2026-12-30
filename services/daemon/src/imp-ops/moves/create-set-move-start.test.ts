import { expect, onTestFinished, test } from 'bun:test';
import {
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { MoveOpenReplySchema } from '@impz/api';
import { readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startStubServiceAgent } from '@impz/testing/stand-in/vm/start-stub-service-agent';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildRefused } from '../../core/tables/refused';
import { MOVE_HEADER_ANNOTATION, MoveHeaderSchema } from '../../features/moves/move-header';
import { readSendIndex } from '../../features/moves/read-send-index';
import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { openPreClaimConversionDatabase } from '../../impd/test-utils/open-pre-claim-conversion-database';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { buildMoveStartClaimKey } from '../../platform/db/build-move-start-claim-key';
import { listColdBoots, writeColdBootRow } from '../../platform/db/list-cold-boots';
import { readImpById, readImpByName } from '../../platform/db/list-imps';
import { listMoveTickets } from '../../platform/db/read-move-ticket';
import { readOpenSendTicket } from '../../platform/db/read-send-ticket';
import { runMigrations } from '../../platform/db/run-migrations';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { toClaimKey } from '../../platform/db/to-imp-claim';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeArtifactHold } from '../../platform/db/write-artifact-hold';
import { requireImpChange } from '../../services/access/principal/require-imp-change';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import {
  createUbuntuImage,
  createZfsUbuntuImage,
  setupMoveHosts,
} from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import { createTestMoveClaims } from '../../test-utils/imp-ops/create-test-move-claims';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestImpRightsWriter } from '../../test-utils/platform/create-test-imp-rights-writer';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImageUnnamed } from '../../test-utils/platform/seed-image-unnamed';
import { seedMoveClaim } from '../../test-utils/platform/seed-move-claim';
import { buildPausedHistorySeal } from '../../test-utils/vm/build-paused-history-seal';
import { buildPausedMoveSource } from '../../test-utils/vm/build-paused-move-source';
import { buildSlowCommitStorage } from '../../test-utils/vm/build-slow-commit-storage';
import { buildStubStorageFaults } from '../../test-utils/vm/build-stub-storage-faults';
import { buildStubZfsStorage } from '../../test-utils/vm/build-stub-zfs-storage';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { buildArtifactsDir, buildSystemDrivePath } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { createSetMoveStart } from './create-set-move-start';
import { createMoveSender } from './move-sender';

async function setupTest(options: Readonly<MoveHostsOptions> = {}) {
  const hosts = await setupMoveHosts({
    ...options,
    target: { env: { IMP_MOVE_SETS: 'true' }, ...options.target },
  });

  await createUbuntuImage(hosts.source);
  await createUbuntuImage(hosts.target);

  return {
    ...hosts,
    createImp: (name: string) => createReadyImp(hosts.sourceApp.client, { name, image: 'ubuntu' }),
    startMove: (name: string, to?: string) =>
      hosts.source.moves.start({
        target: { kind: 'name', name },
        to: to ?? hosts.targetIssuer,
      }),
    readImp: (name: string) => readImpByName(hosts.source.db, name),
    convertSending: async (impId: string) => {
      const db = hosts.source.db;

      await runSql(
        db,
        `UPDATE imps SET move_state = 'sending', claim_feature = NULL, claim_key = NULL,
           claim_owner_may = NULL, claim_hidden = NULL, claim_refusal = NULL WHERE id = ?`,
        [impId],
      );

      await runMigrations(db, REGISTERED_MIGRATIONS);

      return readImpById(db, impId);
    },
    readSets: () => runSql(hosts.source.db, 'SELECT name, holder FROM set_indexes'),
    readHolders: () =>
      runSql(hosts.source.db, "SELECT holder FROM artifact_holders WHERE holder LIKE 'set:move/%'"),
    readSourceDisks: () =>
      runSql(hosts.source.db, "SELECT id FROM artifacts WHERE kind = 'move-disk'"),
    readSendTicket: (impId: string) => readOpenSendTicket(hosts.source.db, impId),
    readReceived: () => listMoveTickets(hosts.target.db),
  };
}

test('it starts a move of a stopped imp: the imp is sending, its disk is published as the set, and both hosts hold the ticket', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const started = await ctx.startMove('dev');
  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const sent = await ctx.readSendTicket(created.id);
  const received = await ctx.readReceived();

  expect({
    started,
    moveState: imp?.moveState,
    sets,
    sent: { id: sent?.id, issuer: sent?.peer_issuer, set: sent?.set_name },
    received: received.map((row) => ({ id: row.id, kind: row.kind, name: row.name })),
  }).toStrictEqual({
    started: { ticketId: expect.any(String), phase: 'open' },
    moveState: 'sending',
    sets: [{ name: `move/${started.ticketId}`, holder: `set:move/${started.ticketId}` }],
    sent: { id: started.ticketId, issuer: ctx.targetIssuer, set: `move/${started.ticketId}` },
    received: [{ id: started.ticketId, kind: 'set', name: 'dev' }],
  });
});

test('it refuses a move before stopping the imp or offering its unsettled address to the peer', async () => {
  const ctx = await setupTest();

  ctx.source.fake.agent.version = '0.10.0';

  const imp = await ctx.createImp('dev');

  const path = ctx.source.fake.findVsockPath(imp.id);

  invariant(path !== null);

  const agent = await startStubServiceAgent(path, { knowsServices: true });

  onTestFinished(agent.close);

  await ctx.sourceApp.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 3000,
  });

  agent.cutNextMutation('before');

  await expect(
    ctx.sourceApp.client.services.add({
      name: 'dev',
      service: { name: 'web', argv: ['other'] },
      port: 4000,
      replace: true,
    }),
  ).rejects.toThrow();

  await expect(ctx.startMove('dev')).rejects.toMatchObject({ code: 'BUSY' });

  const current = await ctx.readImp('dev');

  expect({
    state: current?.state,
    moveState: current?.moveState,
    received: await ctx.readReceived(),
  }).toStrictEqual({ state: 'running', moveState: null, received: [] });

  await ctx.sourceApp.client.services.list({ name: 'dev' });

  const settled = await ctx.sourceApp.client.imps.url({ name: 'dev' });
  const moved = await ctx.startMove('dev');

  expect(settled.services?.[0]?.port).toBe(3000);
  expect(moved).toMatchObject({ phase: 'open' });
});

test('it opens the ticket for the data of a sparse disk, and records the length of the disk beside it', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const imp = await ctx.readImp('dev');

  invariant(imp, 'the imp was created');

  // a hole of 64 MiB after the disk's few bytes of data
  truncateSync(ctx.source.storage.resolveImpPaths(imp.id).disk, 64 * 1024 ** 2);

  await ctx.startMove('dev');

  const [ticket] = await ctx.readReceived();

  expect({ bytes: ticket?.bytes, diskBytes: ticket?.disk_bytes }).toStrictEqual({
    bytes: expect.toBeWithin(1, 4 * 1024 ** 2),
    diskBytes: imp.diskBytes,
  });
});

test('it opens the ticket for the data of a disk that a zfs host keeps in its dataset', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({ source: { createStorage: sourceZfs.createStorage } });

  await createZfsUbuntuImage(ctx.source);

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const imp = await ctx.readImp('dev');

  invariant(imp, 'the imp was created');
  writeFileSync(ctx.source.storage.resolveImpPaths(imp.id).disk, 'the data of a zfs disk');

  await ctx.startMove('dev');

  const [ticket] = await ctx.readReceived();

  // the receiver's room counts the one block that the data touches as whole
  expect({ bytes: ticket?.bytes, diskBytes: ticket?.disk_bytes }).toStrictEqual({
    bytes: 1024 * 1024,
    diskBytes: imp.diskBytes,
  });
});

test('it offers a zfs host its disk as a zfs-stream bounded by the estimate, and records the stream beside the disk', async () => {
  const sourceZfs = buildStubZfsStorage('tank/a');
  const targetZfs = buildStubZfsStorage('tank/b');

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const started = await ctx.startMove('dev');
  const [ticket] = await ctx.readReceived();

  const layers = await runSql(
    ctx.source.db,
    "SELECT json_extract(part_digests, '$.parts.zfs-stream.sizeBytes') AS streamBytes FROM artifacts WHERE kind = 'move-disk'",
  );

  expect({ format: ticket?.format, streamBytes: ticket?.stream_bytes, layers }).toStrictEqual({
    format: 'zfs-stream',
    streamBytes: Math.ceil(1_048_576 * 1.1) + 64 * 1024 * 1024,
    layers: [{ streamBytes: expect.toSatisfy((bytes: number) => bytes > 312) }],
  });

  expect(started).toMatchObject({ phase: 'open' });
});

test.each(
  (['mark', 'seal', 'open', 'capture', 'publish'] as const).flatMap((name) =>
    (['before-commit', 'after-commit'] as const).map((moment) => ({ name, moment })),
  ),
)(
  'it leaves a zfs imp stopped with no set, no disk and no checkpoint clone when impd restarts at the $moment of its $name step',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 1,
      moment: row.moment,
      step: { kind: 'move-start', name: row.name },
    });

    const sourceZfs = buildStubZfsStorage('tank/a');
    const targetZfs = buildStubZfsStorage('tank/b');

    const ctx = await setupTest({
      source: { createStorage: sourceZfs.createStorage, wrapDatabase: killer.wrap },
      target: { createStorage: targetZfs.createStorage },
    });

    await createZfsUbuntuImage(ctx.source);
    await createZfsUbuntuImage(ctx.target);

    await ctx.createImp('dev');
    await ctx.sourceApp.client.imps.stop({ name: 'dev' });
    await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

    ignoreRejection(
      ctx.startMove('dev'),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    await ctx.source.restartImpd();
    await ctx.source.moves.waitForRecovery();

    await waitFor(async () => {
      const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

      expect(operation?.state).toBe('failed');
    });

    await runArtifactRetention(ctx.source);

    const imp = await ctx.readImp('dev');
    const sets = await ctx.readSets();
    const holders = await ctx.readHolders();
    const disks = await ctx.readSourceDisks();

    const moveClones = sourceZfs
      .readPool()
      .listDatasets()
      .filter((name) => name.includes('/mv-'));

    expect({
      state: imp?.state,
      moveState: imp?.moveState,
      sets,
      holders,
      disks,
      moveClones,
    }).toStrictEqual({
      state: 'stopped',
      moveState: null,
      sets: [],
      holders: [],
      disks: [],
      moveClones: [],
    });
  },
);

test('it rolls back a start that an impd of 9.0.0-rc left open in its mark, and leaves the imp unmarked', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await withImpTransaction(ctx.source.db, (trx, at) =>
    seedMoveClaim(trx, at, created.id, 'sending'),
  );

  const params = JSON.stringify({ requestId: 'r1', impId: created.id, issuer: ctx.targetIssuer });

  await runSql(
    ctx.source.db,
    `INSERT INTO operations (id, kind, target_id, principal, params, state, current_step, cancel_requested, revision, created_at, started_at)
     VALUES ('old', 'move-start', '${created.id}', 'impd', '${params}', 'running', 'mark', 0, 0, 0, 0)`,
  );

  await runSql(
    ctx.source.db,
    `INSERT INTO operation_steps (operation_id, position, name, state, started_at, undo_record) VALUES
     ('old', 0, 'mark', 'running', 0, '{}'),
     ('old', 1, 'seal', 'queued', NULL, NULL),
     ('old', 2, 'open', 'queued', NULL, NULL),
     ('old', 3, 'capture', 'queued', NULL, NULL),
     ('old', 4, 'publish', 'queued', NULL, NULL),
     ('old', 5, 'record', 'queued', NULL, NULL)`,
  );

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  await waitFor(async () => {
    const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

    expect(operation?.state).toBe('failed');
  });

  const imp = await ctx.readImp('dev');

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'stopped',
    moveState: null,
  });
});

test('it carries the cloned digest as the missing name and keeps the actual image reference', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('clay');

  await ctx.sourceApp.client.imps.stop({ name: 'clay' });

  // Only rows from before the image-name migration can lack a name.
  await runSql(ctx.source.db, 'UPDATE imps SET image_name = NULL WHERE id = ?', [created.id]);

  await ctx.startMove('clay');

  const ticket = await ctx.readSendTicket(created.id);

  invariant(ticket);

  const saved = await readSendIndex(ctx.source.db, ticket);

  invariant(saved);

  const header = MoveHeaderSchema.parse(
    JSON.parse(saved.index.annotations[MOVE_HEADER_ANNOTATION] ?? ''),
  );

  expect({
    name: header.image.name,
    ref: header.image.ref,
    digest: header.imp.clonedDigest,
  }).toStrictEqual({
    name: 'sha256:ubuntu',
    ref: 'ubuntu:latest',
    digest: 'sha256:ubuntu',
  });
});

test('it sends the original image metadata after the imp image loses its last name', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const imp = await ctx.readImp('dev');

  invariant(imp?.imageArtifactId !== undefined && imp.imageArtifactId !== null);

  const filesID = imp.imageArtifactId;
  const ref = 'registry.example/ubuntu:original';
  const arch = readHostGuestArch();

  await runSql(
    ctx.source.db,
    'INSERT INTO image_file_metadata (files_id, ref, arch) VALUES (?, ?, ?)',
    [filesID, ref, arch],
  );

  await seedImageUnnamed(ctx.source, { artifactId: filesID });

  await ctx.startMove('dev');

  const ticket = await ctx.readSendTicket(created.id);

  invariant(ticket !== undefined);

  const saved = await readSendIndex(ctx.source.db, ticket);

  invariant(saved);

  const header = MoveHeaderSchema.parse(
    JSON.parse(saved.index.annotations[MOVE_HEADER_ANNOTATION] ?? ''),
  );

  expect({ name: header.image.name, ref: header.image.ref, arch: header.image.arch }).toStrictEqual(
    {
      name: 'ubuntu',
      ref,
      arch,
    },
  );
});

test('it keeps the original move header keys, ports and boot timestamps for a project imp', async () => {
  const ctx = await setupTest();

  const created = await createReadyImp(ctx.sourceApp.client, {
    name: 'clay',
    project: 'kiln',
    labels: { zone: 'east' },
    httpPort: 9234,
    image: 'ubuntu',
    backup: false,
    cpuLimit: 0.5,
    cpuWeight: 175,
  });

  await ctx.sourceApp.client.imps.stop({ name: 'kiln/clay' });

  await ctx.source.db.transaction().execute((trx) =>
    writeColdBootRow(trx, created.id, {
      bootId: 'd2397da2-559b-43f3-8d2f-1bfa46746e9b',
      cause: 'recovery',
      at: new Date('2025-01-03T06:07:08.123Z'),
    }),
  );

  const boots = await listColdBoots(ctx.source.db, created.id);
  const imp = await readImpById(ctx.source.db, created.id);

  invariant(imp);

  await ctx.source.moves.start({ target: { kind: 'resolved', imp }, to: ctx.targetIssuer });

  const ticket = await ctx.readSendTicket(created.id);

  invariant(ticket);

  const saved = await readSendIndex(ctx.source.db, ticket);

  invariant(saved);

  const header: unknown = JSON.parse(saved.index.annotations[MOVE_HEADER_ANNOTATION] ?? '');

  invariant(typeof header === 'object' && header !== null);

  const moved: unknown = Reflect.get(header, 'imp');

  expect(moved).toStrictEqual({
    id: created.id,
    name: 'clay',
    project: 'kiln',
    labels: { zone: 'east' },
    owner: imp.owner,
    httpPort: 9234,
    servicePorts: {},
    clonedDigest: imp.imageDigest,
    vcpus: imp.vcpus,
    memoryMib: imp.memoryMib,
    maxMemoryMib: imp.maxMemoryMib,
    cpu: { limit: 0.5, weight: 175 },
    diskBytes: imp.diskBytes,
    isIdentityResetPending: false,
    isDiskGrowPending: false,
    isBackedUp: false,
    coldBoots: boots,
    egress: { mode: 'open', allow: [] },
    grants: [],
    filteredGrants: [],
    grantsScoped: true,
    scopedGrants: [],
  });
});

test('it publishes the set with the header of the imp in its index, with its checkpoints and no image', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const checkpoint = await ctx.sourceApp.client.checkpoints.create({
    name: 'dev',
    label: 'before',
  });

  const started = await ctx.startMove('dev');

  const row = await ctx.source.db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('name', '=', `move/${started.ticketId}`)
    .executeTakeFirstOrThrow();

  const index = OciIndexSchema.parse(JSON.parse(row.index_json));

  const header = MoveHeaderSchema.parse(
    JSON.parse(index.annotations[MOVE_HEADER_ANNOTATION] ?? ''),
  );

  expect({
    imp: { id: header.imp.id, name: header.imp.name, project: header.imp.project ?? null },
    checkpoints: header.checkpoints,
    image: header.image.isIncluded,
    streams: header.streams,
    warm: header.warm,
  }).toStrictEqual({
    imp: { id: created.id, name: 'dev', project: null },
    checkpoints: [
      {
        label: 'before',
        createdAt: new Date(checkpoint.createdAt),
        diskBytes: expect.any(Number),
        identity: { origin: created.id, wasPending: false },
      },
    ],
    image: false,
    streams: null,
    warm: null,
  });
});

test('it carries the checkpoints oldest first as one history of deltas, which the set holds, and counts them in the ticket', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

  writeFileSync(disk, Buffer.alloc(2 * 1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'first' });

  writeFileSync(disk, Buffer.alloc(2 * 1024 ** 2, 2));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'second' });

  const started = await ctx.startMove('dev');

  const histories = await runSql(
    ctx.source.db,
    "SELECT a.parts, h.holder FROM artifacts a JOIN artifact_holders h ON h.artifact_id = a.id WHERE a.kind = 'checkpoint-history'",
  );

  const row = await ctx.source.db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('name', '=', `move/${started.ticketId}`)
    .executeTakeFirstOrThrow();

  const index = OciIndexSchema.parse(JSON.parse(row.index_json));

  const [ticket] = await ctx.readReceived();

  expect({
    histories,
    manifests: index.manifests.length,
    ticket: {
      checkpoints: ticket?.checkpoints,
      checkpointBytes: ticket?.checkpoint_bytes,
      maxDiskBytes: ticket?.max_checkpoint_disk_bytes,
    },
  }).toStrictEqual({
    histories: [{ parts: '["delta-0","delta-1"]', holder: `set:move/${started.ticketId}` }],
    manifests: 2,

    // each delta holds 2 MiB of data and two 13-byte record headers, so it rounds up to 3 MiB
    ticket: { checkpoints: 2, checkpointBytes: 6 * 1024 ** 2, maxDiskBytes: 2 * 1024 ** 2 },
  });
});

test.each(
  (['mark', 'seal'] as const).flatMap((name) =>
    (['before-commit', 'after-commit'] as const).map((moment) => ({ name, moment })),
  ),
)(
  'it keeps the checkpoints and leaves no history when impd restarts at the $moment of the $name step',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 1,
      moment: row.moment,
      step: { kind: 'move-start', name: row.name },
    });

    const ctx = await setupTest({ source: { wrapDatabase: killer.wrap } });
    const created = await ctx.createImp('dev');

    await ctx.sourceApp.client.imps.stop({ name: 'dev' });

    writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(4096, 7));

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'kept' });

    ignoreRejection(
      ctx.startMove('dev'),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    await ctx.source.restartImpd();
    await ctx.source.moves.waitForRecovery();

    await waitFor(async () => {
      const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

      expect(operation?.state).toBe('failed');
    });

    await runArtifactRetention(ctx.source);

    const checkpoints = await ctx.sourceApp.client.checkpoints.list({ name: 'dev' });

    const histories = await runSql(
      ctx.source.db,
      "SELECT id FROM artifacts WHERE kind = 'checkpoint-history'",
    );

    const staged = await ctx.source.storage.readArtifactKeys('new-');

    expect({
      labels: checkpoints.map((checkpoint) => checkpoint.label),
      histories,
      staged,
    }).toStrictEqual({
      labels: ['kept'],
      histories: [],
      staged: [],
    });
  },
);

test('it refuses a move whose checkpoints’ history would pass the room above the disk reserve, and keeps the checkpoints', async () => {
  // the host's free bytes, less those of each file in a folder that an artifact is written into,
  // as a real disk's free bytes fall while the history is written
  const room = { availableBytes: 1024 ** 4 };

  const written = new Set<string>();

  const ctx = await setupTest({
    source: {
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
          writeArtifactTree: (key, write) =>
            backend.writeArtifactTree(key, (directory) => {
              written.add(directory);

              return write(directory);
            }),
        };
      },
      boundaries: {
        readDiskSpace: () => {
          const files = [...written]
            .filter((directory) => existsSync(directory))
            .flatMap((directory) => readdirSync(directory).map((name) => join(directory, name)));

          const writtenBytes = files.reduce((sum, path) => sum + statSync(path).size, 0);

          return Promise.resolve({
            usedBytes: 0,
            availableBytes: room.availableBytes - writtenBytes,
          });
        },
      },
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

  writeFileSync(disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  writeFileSync(disk, Buffer.alloc(1024 ** 2, 2));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

  // each delta takes 1 MiB and a header: the room holds one, and not both
  room.availableBytes = 1024 ** 3 + 1.5 * 1024 ** 2;

  const started = ctx.startMove('dev');

  await expect(started).rejects.toThrow('not enough free disk');

  const checkpoints = await ctx.sourceApp.client.checkpoints.list({ name: 'dev' });
  const received = await ctx.readReceived();
  const staged = await ctx.source.storage.readArtifactKeys('new-');

  expect({
    labels: checkpoints.map((checkpoint) => checkpoint.label),
    received,
    staged,
  }).toStrictEqual({ labels: ['two', 'one'], received: [], staged: [] });
});

test('it starts a move whose checkpoints’ history fits the room above the disk reserve', async () => {
  const ctx = await setupTest({ source: { env: { IMP_DISK_RESERVE_GIB: '1' } } });
  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  ctx.source.diskUsage.availableBytes = 1024 ** 3 + 1.5 * 1024 ** 2;

  const started = await ctx.startMove('dev');

  expect(started).toStrictEqual({ ticketId: expect.any(String), phase: 'open' });
});

test('it starts a move whose two equal checkpoints’ history fits the room above the disk reserve', async () => {
  const ctx = await setupTest({ source: { env: { IMP_DISK_RESERVE_GIB: '1' } } });
  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

  // the first delta takes 1 MiB and a header, and the second, of an unchanged disk, takes nothing
  ctx.source.diskUsage.availableBytes = 1024 ** 3 + 1.5 * 1024 ** 2;

  const started = await ctx.startMove('dev');

  expect(started).toStrictEqual({ ticketId: expect.any(String), phase: 'open' });
});

test('it reads the disk usage a few times, not once per changed block, as it writes a history that changes 200 blocks', async () => {
  const reads = { count: 0 };

  const ctx = await setupTest({
    source: {
      boundaries: {
        readDiskSpace: () => {
          reads.count += 1;

          return Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 });
        },
      },
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

  truncateSync(disk, 200 * 1024 ** 2);

  const handle = openSync(disk, 'r+');

  for (const block of Array.from({ length: 200 }, (_, index) => index)) {
    writeSync(handle, Buffer.from([1]), 0, 1, block * 1024 ** 2);
  }

  closeSync(handle);

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  const before = reads.count;

  await ctx.startMove('dev');

  expect(reads.count - before).toBeLessThanOrEqual(10);
});

test('it removes the files of a history named at its key when its write fails before the history’s row', async () => {
  const ctx = await setupTest({
    source: {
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
          renameArtifact: async (from, to) => {
            await backend.renameArtifact(from, to);

            if (to.startsWith('ch-')) {
              throw new Error('impd stopped after the rename');
            }
          },
        };
      },
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(4096, 7));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  const started = ctx.startMove('dev');

  await expect(started).rejects.toThrow('impd stopped after the rename');

  const histories = await ctx.source.storage.readArtifactKeys('ch-');

  expect(histories).toStrictEqual([]);
});

test('it opens the move on the receiver only once the checkpoints’ history is sealed', async () => {
  const seal = { isOpenedFirst: false };
  const paused = buildPausedHistorySeal();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(4096, 7));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev' });

  const started = ctx.startMove('dev');

  await paused.reached;

  seal.isOpenedFirst = await waitFor(
    async () => {
      const received = await ctx.readReceived();

      expect(received).toBeArrayOfSize(1);

      return true;
    },
    { timeoutMs: 1000 },
  ).catch(() => false);

  paused.release();

  const result = await started;

  expect({ started: result, isOpenedFirst: seal.isOpenedFirst }).toStrictEqual({
    started: { ticketId: expect.any(String), phase: 'open' },
    isOpenedFirst: false,
  });
});

test('it writes and seals the checkpoints’ history while the imp runs, and stops the imp only after', async () => {
  const paused = buildPausedHistorySeal();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'before' });

  const started = ctx.startMove('dev');

  await paused.reached;

  const sealing = await ctx.readImp('dev');

  paused.release();

  await started;

  const imp = await ctx.readImp('dev');

  expect({
    sealing: { state: sealing?.state, moveState: sealing?.moveState },
    started: { state: imp?.state, moveState: imp?.moveState },
  }).toStrictEqual({
    sealing: { state: 'running', moveState: null },
    started: { state: 'stopped', moveState: 'sending' },
  });
});

test('it writes the checkpoints’ history once when they stay as they were until the imp stops', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

  const started = ctx.startMove('dev');

  await paused.opened;

  const reading = await ctx.readImp('dev');

  paused.release();

  await started;

  const [ticket] = await ctx.readReceived();

  expect({
    reading: { state: reading?.state, moveState: reading?.moveState },
    opens: paused.countOpens(),
    checkpoints: ticket?.checkpoints,
  }).toStrictEqual({
    reading: { state: 'running', moveState: null },
    opens: 1,
    checkpoints: 2,
  });
});

test('it refuses a second start while the first writes its history, and the first start goes on', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'kept' });

  const first = ctx.startMove('dev');

  await paused.opened;

  const second = ctx.startMove('dev');

  await expect(second).rejects.toThrow('has a move already');

  paused.release();

  const started = await first;
  const sent = await ctx.readSendTicket(created.id);

  expect({ opens: paused.countOpens(), sent: sent?.id }).toStrictEqual({
    opens: 1,
    sent: started.ticketId,
  });
});

test('it leaves the mark of a start under way when a second start is refused', async () => {
  const gate = Promise.withResolvers<void>();

  const ctx = await setupTest({
    hook: async (_request, forward) => {
      await gate.promise;

      return forward();
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'kept' });

  const first = ctx.startMove('dev');

  await waitFor(async () => {
    const imp = await ctx.readImp('dev');

    expect(imp?.moveState).toBe('sending');
  });

  const second = ctx.startMove('dev');

  await expect(second).rejects.toThrow('has a move already');

  const during = await ctx.readImp('dev');

  gate.resolve();

  const started = await first;
  const imp = await ctx.readImp('dev');
  const sent = await ctx.readSendTicket(created.id);

  expect({ during: during?.moveState, moveState: imp?.moveState, sent: sent?.id }).toStrictEqual({
    during: 'sending',
    moveState: 'sending',
    sent: started.ticketId,
  });
});

test('it writes the history again, with every checkpoint, when a checkpoint is made while the first history is written', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

  writeFileSync(disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'first' });

  const started = ctx.startMove('dev');

  await paused.opened;

  writeFileSync(disk, Buffer.alloc(1024 ** 2, 2));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'second' });

  paused.release();

  const result = await started;

  const histories = await runSql(
    ctx.source.db,
    "SELECT a.parts, h.holder FROM artifacts a JOIN artifact_holders h ON h.artifact_id = a.id WHERE a.kind = 'checkpoint-history'",
  );

  const row = await ctx.source.db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('name', '=', `move/${result.ticketId}`)
    .executeTakeFirstOrThrow();

  const index = OciIndexSchema.parse(JSON.parse(row.index_json));

  const header = MoveHeaderSchema.parse(
    JSON.parse(index.annotations[MOVE_HEADER_ANNOTATION] ?? ''),
  );

  const [ticket] = await ctx.readReceived();

  expect({
    opens: paused.countOpens(),
    labels: header.checkpoints.map((checkpoint) => checkpoint.label),
    histories,
    checkpoints: ticket?.checkpoints,
  }).toStrictEqual({
    opens: 2,
    labels: ['first', 'second'],
    histories: [{ parts: '["delta-0","delta-1"]', holder: `set:move/${result.ticketId}` }],
    checkpoints: 2,
  });
});

test('it opens the move with new history while a labelled hold keeps the first history', async () => {
  const paused = buildPausedHistorySeal();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(4096, 7));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'first' });

  const move = ctx.startMove('dev');

  await paused.reached;

  const marked = await ctx.source.db
    .selectFrom('artifacts')
    .select(['id', 'storage_key'])
    .where('kind', '=', 'checkpoint-history')
    .where('origin_imp_id', '=', created.id)
    .executeTakeFirstOrThrow();

  try {
    await withImpTransaction(ctx.source.db, (trx) =>
      writeArtifactHold(trx, marked.id, { holder: 'backups:archive', label: 'pending' }),
    );

    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'second' });
  } finally {
    paused.release();
  }

  const started = await move;
  const [received] = await ctx.readReceived();

  await runArtifactRetention(ctx.source);

  const holds = await ctx.source.db
    .selectFrom('file_holds')
    .select(['holder', 'label'])
    .where('artifact_id', '=', marked.id)
    .execute();

  const delta = await ctx.source.storage.readPartState(marked.storage_key, 'delta-0');

  expect({
    started,
    received: { id: received?.id, checkpoints: received?.checkpoints },
    holds,
    delta,
  }).toStrictEqual({
    started: { ticketId: expect.any(String), phase: 'open' },
    received: { id: started.ticketId, checkpoints: 2 },
    holds: [{ holder: 'backups:archive', label: 'pending' }],
    delta: 'present',
  });
});

test('it writes the history again without a checkpoint deleted while the first history is written', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

  writeFileSync(disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'first' });

  writeFileSync(disk, Buffer.alloc(1024 ** 2, 2));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'second' });

  const started = ctx.startMove('dev');

  await paused.opened;

  await ctx.sourceApp.client.checkpoints.remove({ name: 'dev', checkpoint: 'first' });

  paused.release();

  const result = await started;

  const row = await ctx.source.db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('name', '=', `move/${result.ticketId}`)
    .executeTakeFirstOrThrow();

  const index = OciIndexSchema.parse(JSON.parse(row.index_json));

  const header = MoveHeaderSchema.parse(
    JSON.parse(index.annotations[MOVE_HEADER_ANNOTATION] ?? ''),
  );

  const [ticket] = await ctx.readReceived();

  expect({
    labels: header.checkpoints.map((checkpoint) => checkpoint.label),
    checkpoints: ticket?.checkpoints,
  }).toStrictEqual({ labels: ['second'], checkpoints: 1 });
});

test('it deletes a zfs checkpoint whose clone the mark reads before the imp stops, writes the history again without it, and leaves no clone or retired dataset', async () => {
  const paused = buildPausedMoveSource();
  const sourceZfs = buildStubZfsStorage('tank/a');

  const ctx = await setupTest({
    source: { createStorage: (dataDir) => paused.wrap(sourceZfs.createStorage(dataDir)) },
  });

  await createZfsUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const disk = ctx.source.storage.resolveImpPaths(created.id).disk;

  writeFileSync(disk, 'the first data');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'first' });

  writeFileSync(disk, 'the second data');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'second' });

  const started = ctx.startMove('dev');

  await paused.opened;

  await ctx.sourceApp.client.checkpoints.remove({ name: 'dev', checkpoint: 'first' });

  paused.release();

  const result = await started;

  await runArtifactRetention(ctx.source);

  const kept = await ctx.sourceApp.client.checkpoints.list({ name: 'dev' });

  const row = await ctx.source.db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('name', '=', `move/${result.ticketId}`)
    .executeTakeFirstOrThrow();

  const index = OciIndexSchema.parse(JSON.parse(row.index_json));

  const header = MoveHeaderSchema.parse(
    JSON.parse(index.annotations[MOVE_HEADER_ANNOTATION] ?? ''),
  );

  await waitFor(() => {
    expect(
      sourceZfs
        .readPool()
        .listDatasets()
        .filter((name) => name.includes('/retired/') || name.includes('/mv-')),
    ).toStrictEqual([]);
  });

  expect({
    kept: kept.map((checkpoint) => checkpoint.label),
    carried: header.checkpoints.map((checkpoint) => checkpoint.label),
  }).toStrictEqual({ kept: ['second'], carried: ['second'] });
});

test('it refuses a move whose history has no room before it stops the imp, and keeps the imp running with its checkpoints', async () => {
  const ctx = await setupTest({ source: { env: { IMP_DISK_RESERVE_GIB: '1' } } });
  const created = await ctx.createImp('dev');

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'kept' });

  // the delta takes 1 MiB and a header, which the room above the reserve has no space for
  ctx.source.diskUsage.availableBytes = 1024 ** 3 + 512 * 1024;

  const started = ctx.startMove('dev');

  await expect(started).rejects.toThrow('not enough free disk');

  const imp = await ctx.readImp('dev');
  const checkpoints = await ctx.sourceApp.client.checkpoints.list({ name: 'dev' });
  const staged = await ctx.source.storage.readArtifactKeys('new-');

  expect({
    state: imp?.state,
    moveState: imp?.moveState,
    labels: checkpoints.map((checkpoint) => checkpoint.label),
    staged,
  }).toStrictEqual({ state: 'running', moveState: null, labels: ['kept'], staged: [] });
});

test('it refuses a move whose history has no room before it stops the imp when a checkpoint is made during the write', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    source: {
      env: { IMP_DISK_RESERVE_GIB: '1' },
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  const created = await ctx.createImp('dev');

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const started = ctx.startMove('dev');

  await paused.opened;

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

  // the first delta takes 1 MiB and a header, which the room above the reserve has no space for
  ctx.source.diskUsage.availableBytes = 1024 ** 3 + 512 * 1024;

  paused.release();

  await expect(started).rejects.toThrow('not enough free disk');

  const imp = await ctx.readImp('dev');

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'running',
    moveState: null,
  });
});

test('it refuses a move of more checkpoints than it carries before it stops the imp, and keeps the imp running', async () => {
  const ctx = await setupTest({ maxCheckpoints: 1 });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

  const started = ctx.startMove('dev');

  await expect(started).rejects.toThrow('the imp has 2 checkpoints, and a move carries at most 1');

  const imp = await ctx.readImp('dev');
  const checkpoints = await ctx.sourceApp.client.checkpoints.list({ name: 'dev' });

  expect({
    state: imp?.state,
    moveState: imp?.moveState,
    labels: checkpoints.map((checkpoint) => checkpoint.label),
  }).toStrictEqual({ state: 'running', moveState: null, labels: ['two', 'one'] });
});

test('it refuses a move whose checkpoints pass the limit while it writes their history, before it stops the imp', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    maxCheckpoints: 1,
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const started = ctx.startMove('dev');

  await paused.opened;

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

  paused.release();

  await expect(started).rejects.toThrow('the imp has 2 checkpoints, and a move carries at most 1');

  const imp = await ctx.readImp('dev');

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'running',
    moveState: null,
  });
});

test('it writes the history after the stop when the read before it fails, and the move goes on', async () => {
  const faults = buildStubStorageFaults();
  const sourceZfs = buildStubZfsStorage('tank/a');

  const ctx = await setupTest({
    source: { createStorage: (dataDir) => faults.wrap(sourceZfs.createStorage(dataDir)) },
  });

  await createZfsUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, 'the first data');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  // a restore that retires the disk between the lookup of a snapshot and its clone
  faults.failOnce(
    'openMoveSource',
    new Error("cannot open 'tank/a/imps/dev@cp-one': snapshot does not exist"),
  );

  const started = await ctx.startMove('dev');
  const [ticket] = await ctx.readReceived();

  expect({ started, checkpoints: ticket?.checkpoints }).toStrictEqual({
    started: { ticketId: expect.any(String), phase: 'open' },
    checkpoints: 1,
  });
});

test('it removes on a later close each zfs clone whose first close failed, and the move goes on', async () => {
  const sourceZfs = buildStubZfsStorage('tank/a');

  const ctx = await setupTest({
    source: { createStorage: (dataDir) => sourceZfs.createStorage(dataDir) },
  });

  await createZfsUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, 'the first data');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  sourceZfs
    .readPool()
    .failOnce((command) => command.startsWith('zfs destroy') && command.includes('/mv-'));

  const started = await ctx.startMove('dev');

  const clones = sourceZfs
    .readPool()
    .listDatasets()
    .filter((name) => name.includes('/mv-'));

  expect({ started, clones }).toStrictEqual({
    started: { ticketId: expect.any(String), phase: 'open' },
    clones: [],
  });
});

test('it keeps the files of a history written again after the stop when a late removal reaches the first history', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const started = ctx.startMove('dev');

  await paused.opened;

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

  paused.release();

  const result = await started;
  const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

  invariant(operation, 'the start ran');

  // a retention pass that picked the first history before the start removed it reaches its files
  await ctx.source.storage.removeArtifact(`ch-${operation.id}`);

  const history = await ctx.source.db
    .selectFrom('artifact_holders')
    .select('artifact_id')
    .where('holder', '=', `set:move/${result.ticketId}`)
    .where('artifact_id', 'like', 'ch-%')
    .executeTakeFirstOrThrow();

  const parts = await Promise.all([
    ctx.source.storage.readPartState(history.artifact_id, 'delta-0'),
    ctx.source.storage.readPartState(history.artifact_id, 'delta-1'),
  ]);

  expect(parts).toStrictEqual(['present', 'present']);
});

test('it frees the room of the first history before it writes the history again after the stop', async () => {
  const paused = buildPausedMoveSource();

  // the host's free bytes, less those of each history's files, staged or committed, as a real
  // disk's free bytes fall while a history is written and rise only once its files are gone
  const room = { availableBytes: 1024 ** 4, artifactsDir: '' };

  const ctx = await setupTest({
    source: {
      env: { IMP_DISK_RESERVE_GIB: '1' },
      createStorage: (dataDir) => {
        room.artifactsDir = buildArtifactsDir(dataDir);

        return paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        );
      },
      boundaries: {
        readDiskSpace: () => {
          const entries = existsSync(room.artifactsDir)
            ? readdirSync(room.artifactsDir, { recursive: true, withFileTypes: true })
            : [];

          const files = entries
            .filter((entry) => entry.isFile() && /\/(?:ch|new)-[^/]+$/u.test(entry.parentPath))
            .map((entry) => join(entry.parentPath, entry.name));

          const writtenBytes = files.reduce((sum, path) => sum + statSync(path).size, 0);

          return Promise.resolve({
            usedBytes: 0,
            availableBytes: room.availableBytes - writtenBytes,
          });
        },
      },
    },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, Buffer.alloc(1024 ** 2, 1));

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const started = ctx.startMove('dev');

  await paused.opened;

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'two' });

  // the first delta takes 1 MiB and a header: the room holds one history, and not two
  room.availableBytes = 1024 ** 3 + 1.5 * 1024 ** 2;

  paused.release();

  const result = await started;

  expect(result).toStrictEqual({ ticketId: expect.any(String), phase: 'open' });
});

test('it refuses an abort while a start writes its history, and the start goes on', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const started = ctx.startMove('dev');

  await paused.opened;

  const aborted = ctx.sourceApp.client.moves.abort({ name: 'dev' });

  await expect(aborted).rejects.toThrow('still starting');

  paused.release();

  const result = await started;

  expect(result).toStrictEqual({ ticketId: expect.any(String), phase: 'open' });
});

test('it refuses an abort that read the imp before a start marked it and recorded its ticket', async () => {
  const paused = buildPausedMoveSource();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        paused.wrap(
          createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          }),
        ),
    },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const started = ctx.startMove('dev');

  await paused.opened;

  // the start marks the imp, records its ticket and ends after the abort read the imp, and before
  // it reads the ticket, which it then finds as it was before the start recorded it
  const sender = createMoveSender({
    claims: createTestMoveClaims(ctx.source.db),
    db: ctx.source.db,
    tickets: {
      readImpTicket: async () => {
        paused.release();

        await started;
      },
      readStatusTicket: () => Promise.resolve(undefined),
      abortTicket: () => Promise.reject(new Error('the abort reads no ticket')),
    },
  });

  const aborted = sender.abort({ kind: 'name', name: 'dev' });

  await expect(aborted).rejects.toThrow('still starting');
});

test.each([
  {
    phase: 'open',
    table: 'operations',
    whileStep: { kind: 'move-start', name: 'open', state: 'running' },
  },
  { phase: 'record', table: 'move_send_tickets' },
] as const)('it aborts the same move after its $phase commit overtakes the call', async (cut) => {
  const atPeer = Promise.withResolvers<void>();
  const sendReply = Promise.withResolvers<void>();
  const abortRead = Promise.withResolvers<void>();
  const allowAbort = Promise.withResolvers<void>();
  const continueStart = Promise.withResolvers<void>();

  onTestFinished(() => {
    sendReply.resolve();
    allowAbort.resolve();
    continueStart.resolve();
  });

  const pause = buildOperationKiller({
    ...cut,
    stopAt: 1,
    moment: 'after-commit',
    pauseAfterCommit: () => continueStart.promise,
  });

  const ctx = await setupTest({
    source: { wrapDatabase: pause.wrap },
    hook: async (_request, forward) => {
      atPeer.resolve();

      await sendReply.promise;

      return forward();
    },
  });

  const imp = await ctx.createImp('dev');

  const start = ctx.startMove('dev');

  ignoreRejection(start, 'manual abort may end the start before it records its ticket');

  await atPeer.promise;

  const abort = ctx.source.moves.abort({ kind: 'name', name: 'dev' }, async () => {
    abortRead.resolve();

    await allowAbort.promise;

    return { principal: buildMockPrincipal({ revokedBy: [] }), nowMs: ctx.source.now() };
  });

  ignoreRejection(abort, 'the test checks the outcome after letting the start overtake abort');

  await abortRead.promise;

  sendReply.resolve();

  await pause.stopped;

  allowAbort.resolve();

  const status = await abort;
  const after = await ctx.readImp('dev');
  const ticket = await ctx.readSendTicket(imp.id);

  expect({ move: status.state, claim: after?.claim, liveTicket: ticket }).toStrictEqual({
    move: null,
    claim: undefined,
    liveTicket: undefined,
  });
});

test('it refuses to cancel a move start after its ticket commit while record is still running', async () => {
  const continueStart = Promise.withResolvers<void>();

  onTestFinished(() => {
    continueStart.resolve();
  });

  const pause = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    table: 'move_send_tickets',
    pauseAfterCommit: () => continueStart.promise,
  });

  const ctx = await setupTest({ source: { wrapDatabase: pause.wrap } });
  const imp = await ctx.createImp('dev');

  const start = ctx.startMove('dev');

  ignoreRejection(start, 'the fixture inspects the operation at the record commit');

  await pause.stopped;

  const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');
  const ticket = await ctx.readSendTicket(imp.id);

  invariant(operation && ticket);

  await expect(ctx.sourceApp.client.operations.cancel({ id: operation.id })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  const cancelled = await ctx.source.impd.governed.operations.cancel(operation.id);

  continueStart.resolve();

  const [result] = await Promise.allSettled([start]);

  expect({ step: operation.currentStep, cancelled }).toStrictEqual({
    step: 'record',
    cancelled: 'TOO_LATE',
  });

  expect(result).toStrictEqual({
    status: 'fulfilled',
    value: { ticketId: ticket.id, phase: 'open' },
  });
});

test('it still cancels a move start before record and leaves no send ticket', async () => {
  const atPeer = Promise.withResolvers<void>();
  const sendReply = Promise.withResolvers<void>();

  onTestFinished(() => {
    sendReply.resolve();
  });

  const ctx = await setupTest({
    hook: async (_request, forward) => {
      atPeer.resolve();

      await sendReply.promise;

      return forward();
    },
  });

  const imp = await ctx.createImp('dev');

  const start = ctx.startMove('dev');

  ignoreRejection(start, 'the fixture cancels this start before record');

  await atPeer.promise;

  const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

  invariant(operation);

  const cancelled = await ctx.source.impd.governed.operations.cancel(operation.id);

  sendReply.resolve();

  await Promise.allSettled([start]);

  const [ended] = await readOperationsOfKind(ctx.source.db, 'move-start');
  const ticket = await ctx.readSendTicket(imp.id);
  const source = await ctx.readImp('dev');

  expect({ cancelled, state: ended?.state, ticket, claim: source?.claim }).toStrictEqual({
    cancelled: undefined,
    state: 'cancelled',
    ticket: undefined,
    claim: undefined,
  });
});

test('it removes the history of a start that the mark refuses for a move under way, and holds no room', async () => {
  // the receiver's accept never reaches the sender, so the first move stays under way
  const ctx = await setupTest({
    receiverHook: (request, forward) =>
      new URL(request.url).pathname.endsWith('/accept')
        ? new Promise<Response>(() => {})
        : forward(request),
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'kept' });

  const first = await ctx.startMove('dev');

  const second = ctx.startMove('dev');

  await expect(second).rejects.toThrow('moving between hosts');

  await runArtifactRetention(ctx.source);

  const histories = await runSql(
    ctx.source.db,
    "SELECT h.holder FROM artifacts a JOIN artifact_holders h ON h.artifact_id = a.id WHERE a.kind = 'checkpoint-history'",
  );

  const all = await runSql(
    ctx.source.db,
    "SELECT id FROM artifacts WHERE kind = 'checkpoint-history'",
  );

  const staged = await ctx.source.storage.readArtifactKeys('new-');
  const room = await ctx.source.diskBudget.readStatus();

  expect({ histories, count: all.length, staged, pendingBytes: room.pendingBytes }).toStrictEqual({
    histories: [{ holder: `set:move/${first.ticketId}` }],
    count: 1,
    staged: [],
    pendingBytes: 0,
  });
});

test('it refuses a move before halting or marking a running imp when a stop hook refuses', async () => {
  const ctx = await setupTest({
    source: {
      boundaries: {
        stopParts: [
          {
            name: 'approval',
            hookCodes: { stop: ['BUSY'] },
            hooks: { beforeStop: () => Promise.resolve(buildRefused('BUSY', 'Work is active.')) },
          },
        ],
      },
    },
  });

  await ctx.createImp('grove');

  await expect(ctx.startMove('grove')).rejects.toMatchObject({ code: 'BUSY' });

  const imp = await ctx.readImp('grove');

  expect({ state: imp?.state, move: imp?.moveState, sets: await ctx.readSets() }).toStrictEqual({
    state: 'running',
    move: null,
    sets: [],
  });
});

test('it logs a part’s omission for the moving imp when it already sleeps', async () => {
  const checked: string[] = [];

  const ctx = await setupTest({
    isShared: true,
    source: {
      boundaries: {
        stopParts: [
          {
            name: 'catalog',
            readMoveOmission: (id) => {
              checked.push(id);

              return Promise.resolve({ count: 2, what: 'catalog item(s)' });
            },
          },
        ],
      },
    },
    target: { env: { IMP_MOVE_SETS: 'true', IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  const grove = await ctx.createImp('grove');

  await ctx.createImp('coast');
  await ctx.source.imps.sleepAllImps();

  const lines = captureImpdLogs();

  await ctx.startMove('grove');

  expect(checked).toStrictEqual([grove.id]);

  expect(lines.filter((line) => line.includes('do not travel'))).toStrictEqual([
    'WARNING impd.move imp=grove 2 catalog item(s) do not travel in a move over a set',
  ]);
});

test('it stops a running imp before offering it to the receiver', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');
  await ctx.startMove('dev');

  const imp = await ctx.readImp('dev');

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'stopped',
    moveState: 'sending',
  });
});

test('it leaves the guest running when exposure commits while a move is checking its start', async () => {
  const gate = buildQueryGate('move_send_tickets');

  const ctx = await setupTest({ source: { wrapDatabase: gate.wrap } });

  await ctx.createImp('dev');

  const imp = await ctx.readImp('dev');

  invariant(imp);

  const starting = ctx.source.moves.start({
    target: {
      kind: 'resolved',
      imp,
      caller: buildMockPrincipal({ revokedBy: [] }),
      checkHeld: () => {
        gate.arm();
      },
    },
    to: ctx.targetIssuer,
  });

  ignoreRejection(starting, 'the test releases the paused move before reading its refusal');

  await gate.reached;

  const writeRights = createTestImpRightsWriter(ctx.source.db);

  await writeRights.writeExposure(imp, { auth: 'none', hash: null, user: null });

  gate.release();

  await expect(starting).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  const current = await ctx.readImp('dev');

  expect(current).toMatchObject({
    state: 'running',
    vmId: imp.vmId,
    moveState: null,
    publicAuth: 'none',
  });
});

test('it refuses a move outside the caller’s current project before it stops the imp', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');

  const imp = await ctx.readImp('dev');

  invariant(imp !== undefined, 'the imp was created');

  const starting = ctx.source.moves.start({
    target: {
      kind: 'resolved',
      imp,
      caller: buildMockPrincipal({
        revokedBy: [],
        grants: [{ on: { projects: ['elsewhere'] }, scope: 'manage' }],
      }),
      checkHeld: (live, current) => {
        requireImpChange(live, {
          current: toImpAttributes(current),
          becomes: null,
          reference: 'dev',
          scope: 'manage',
        });
      },
    },
    to: ctx.targetIssuer,
  });

  await expect(starting).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const after = await ctx.readImp('dev');

  expect({ state: after?.state, moveState: after?.moveState }).toStrictEqual({
    state: 'running',
    moveState: null,
  });
});

test('it refuses a start to a host that takes no moves over sets, and leaves the imp as it was', async () => {
  const ctx = await setupTest({ target: { env: { IMP_MOVE_SETS: 'false' } } });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow('has IMP_MOVE_SETS off');

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const disks = await ctx.readSourceDisks();
  const tickets = await ctx.readReceived();

  expect({ moveState: imp?.moveState, state: imp?.state, sets, disks, tickets }).toStrictEqual({
    moveState: null,
    state: 'stopped',
    sets: [],
    disks: [],
    tickets: [],
  });
});

test('it answers a send whose receiver refuses the connection with BAD_GATEWAY that names the receiver, and leaves the imp stopped with no set', async () => {
  const closedPort = claimFreePorts(1).take();

  // the open call dials a loopback port that nothing listens on, as it dials a receiver that died
  const ctx = await setupTest({
    source: { env: { IMP_MOVE_SETS: 'true' } },
    hook: (request, forward) =>
      new URL(request.url).pathname === '/move/open'
        ? fetch(`http://127.0.0.1:${String(closedPort)}/move/open`, { method: 'POST' })
        : forward(),
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const sending = ctx.sourceApp.client.moves.send({ name: 'dev', to: ctx.targetIssuer });

  await expect(sending).rejects.toMatchObject({
    code: 'BAD_GATEWAY',
    message: expect.stringContaining(`the open of the move on ${ctx.targetIssuer} failed`),
  });

  await runArtifactRetention(ctx.source);

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const disks = await ctx.readSourceDisks();
  const sent = await ctx.readSendTicket(created.id);

  expect({ state: imp?.state, moveState: imp?.moveState, sets, disks, sent }).toStrictEqual({
    state: 'stopped',
    moveState: null,
    sets: [],
    disks: [],
    sent: undefined,
  });
});

test('it refuses a start to a host this host does not trust', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');

  const starting = ctx.startMove('dev', 'host:unknown');

  await expect(starting).rejects.toThrow('not a trusted host');

  const imp = await ctx.readImp('dev');

  expect({ moveState: imp?.moveState, state: imp?.state }).toStrictEqual({
    moveState: null,
    state: 'running',
  });
});

test('it refuses a start to a host trusted with no URL, says to trust it again with one, and leaves the imp running', async () => {
  const ctx = await setupTest();
  const targetKey = await ctx.targetApp.client.hosts.readKey();

  await ctx.createImp('dev');
  await ctx.sourceApp.client.hosts.untrust({ name: 'target' });
  await ctx.sourceApp.client.hosts.trust({ name: 'target', key: targetKey.key });

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow(
    `${ctx.targetIssuer} has no URL on record: run impz hosts untrust, then impz hosts trust with --url`,
  );

  const imp = await ctx.readImp('dev');

  expect({ moveState: imp?.moveState, state: imp?.state }).toStrictEqual({
    moveState: null,
    state: 'running',
  });
});

test('it refuses a start of an imp that has a move under way, and leaves that move as it was', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');
  const first = await ctx.startMove('dev');

  const second = ctx.startMove('dev');

  await expect(second).rejects.toThrow('moving between hosts');

  const sent = await ctx.readSendTicket(created.id);

  expect(sent?.id).toBe(first.ticketId);
});

test('it undoes a start whose ticket the receiver would stop waiting on too soon, and leaves the imp stopped with no set', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');

  // the sender's clock runs 21 min ahead of the receiver's, which leaves 9 of the 30 min
  ctx.source.advance(21 * 60 * 1000);

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow('stop waiting');

  await runArtifactRetention(ctx.source);

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const disks = await ctx.readSourceDisks();
  const sent = await ctx.readSendTicket(created.id);

  expect({ state: imp?.state, moveState: imp?.moveState, sets, disks, sent }).toStrictEqual({
    state: 'stopped',
    moveState: null,
    sets: [],
    disks: [],
    sent: undefined,
  });
});

test('it leaves an imp that a start is marking to that start when the host recovers its moves', async () => {
  const gate = Promise.withResolvers<void>();

  const ctx = await setupTest({
    hook: async (_request, forward) => {
      await gate.promise;

      return forward();
    },
  });

  await ctx.createImp('dev');

  const starting = ctx.startMove('dev');

  await waitFor(async () => {
    const imp = await ctx.readImp('dev');

    expect(imp?.moveState).toBe('sending');
  });

  await ctx.source.moves.recover();
  await ctx.source.moves.waitForRecovery();

  const during = await ctx.readImp('dev');

  gate.resolve();

  await starting;

  expect(during?.moveState).toBe('sending');
});

test('it leaves the imp sending and the set published when every undo runs after the ticket is recorded', async () => {
  const ctx = await setupTest();
  const created = await ctx.createImp('dev');
  const started = await ctx.startMove('dev');
  const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

  const released: string[] = [];

  const moveStart = createSetMoveStart({
    claims: createTestMoveClaims(ctx.source.db),
    db: ctx.source.db,
    storage: ctx.source.storage,
    diskBudget: ctx.source.diskBudget,
    artifacts: {
      createArtifact: () => Promise.reject(new Error('an undo creates nothing')),
      holdArtifact: () => Promise.reject(new Error('an undo holds nothing')),
      waitForSeals: () => Promise.reject(new Error('an undo waits for no seal')),
      commitStaged: () => Promise.reject(new Error('an undo commits nothing')),
      releaseArtifact: (id) => {
        released.push(id);

        return Promise.resolve();
      },
    },
    sets: {
      publishSet: () => Promise.reject(new Error('an undo publishes nothing')),
      releaseSet: (name) => {
        released.push(name);

        return Promise.resolve();
      },
    },
    maxCheckpoints: 4096,
    readParts: () => {
      throw new Error('an undo needs no part of the composition root');
    },
    findRunner: () => {
      throw new Error('an undo that finds no open operation needs no runner');
    },
  });

  for (const step of moveStart.definition.steps.toReversed()) {
    await step.undo?.({
      operationId: operation?.id ?? '',
      targetId: created.id,
      params: { requestId: 'r', impId: created.id, issuer: ctx.targetIssuer },
      signal: new AbortController().signal,
      undoRecord: null,
    });
  }

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();

  expect({ released, moveState: imp?.moveState, sets }).toStrictEqual({
    released: [],
    moveState: 'sending',
    sets: [{ name: `move/${started.ticketId}`, holder: `set:move/${started.ticketId}` }],
  });
});

test('it leaves the imp stopped with no set and no disk when the capture of the disk fails', async () => {
  const ctx = await setupTest({
    source: {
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
          captureArtifactDisk: async (key, impId) => {
            await backend.captureArtifactDisk(key, impId);

            throw new Error('the disk could not be read');
          },
        };
      },
    },
  });

  await ctx.createImp('dev');

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow();

  await runArtifactRetention(ctx.source);

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const disks = await ctx.readSourceDisks();

  expect({ state: imp?.state, moveState: imp?.moveState, sets, disks }).toStrictEqual({
    state: 'stopped',
    moveState: null,
    sets: [],
    disks: [],
  });
});

test('it keeps the imp marked while the captured disk cannot be committed, and leaves no hold once a restart commits it', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');

  // each run of the captured disk's operation fails at the start of its commit, and leaves the
  // operation open with the commit to run
  await runSql(
    ctx.source.db,
    "CREATE TRIGGER refuse_commit BEFORE UPDATE ON operation_steps WHEN NEW.name = 'commit' AND (SELECT kind FROM operations WHERE id = NEW.operation_id) = 'artifact-create' BEGIN SELECT RAISE(ABORT, 'no commit'); END",
  );

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow();

  const during = await ctx.readImp('dev');

  await runSql(ctx.source.db, 'DROP TRIGGER refuse_commit');

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  await waitFor(async () => {
    const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

    expect(operation?.state).toBe('failed');
  });

  await runArtifactRetention(ctx.source);

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const holders = await ctx.readHolders();
  const disks = await ctx.readSourceDisks();

  expect({
    during: during?.moveState,
    state: imp?.state,
    moveState: imp?.moveState,
    sets,
    holders,
    disks,
  }).toStrictEqual({
    during: 'sending',
    state: 'stopped',
    moveState: null,
    sets: [],
    holders: [],
    disks: [],
  });
});

test('it finishes a converted start when impd restarts after the ticket was recorded', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'after-commit',
    table: 'move_send_tickets',
  });

  const ctx = await setupTest({
    source: { openDatabase: openPreClaimConversionDatabase, wrapDatabase: killer.wrap },
  });

  const created = await ctx.createImp('dev');

  ignoreRejection(
    ctx.startMove('dev'),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  const converted = await ctx.convertSending(created.id);

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  await waitFor(async () => {
    const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

    expect(operation?.state).toBe('succeeded');
  });

  const imp = await ctx.readImp('dev');
  const sent = await ctx.readSendTicket(created.id);
  const sets = await ctx.readSets();

  expect({
    owner: toClaimKey(converted?.claim),
    moveState: imp?.moveState,
    sets,
  }).toStrictEqual({
    owner: { feature: 'moves', key: `leaving/${sent?.id}` },
    moveState: 'sending',
    sets: [{ name: `move/${sent?.id}`, holder: `set:move/${sent?.id}` }],
  });
});

test('it records no ticket from a paused start when an abort and a second start came in between', async () => {
  const gate = Promise.withResolvers<void>();

  const ctx = await setupTest({
    hook: async (_request, forward) => {
      await gate.promise;

      return forward();
    },
  });

  const created = await ctx.createImp('dev');

  const first = ctx.startMove('dev');

  await waitFor(async () => {
    const imp = await ctx.readImp('dev');

    expect(imp?.moveState).toBe('sending');
  });

  await ctx.sourceApp.client.moves.abort({ name: 'dev' });

  const second = ctx.startMove('dev');

  gate.resolve();

  const settled = await Promise.allSettled([first, second]);
  const imp = await ctx.readImp('dev');
  const sent = await ctx.readSendTicket(created.id);

  expect({
    outcomes: settled.map((each) => each.status),
    moveState: imp?.moveState,
    sent,
  }).toStrictEqual({
    outcomes: ['rejected', 'rejected'],
    moveState: null,
    sent: undefined,
  });
});

test('it refuses a start of the imp while a move start has marked it', async () => {
  const gate = Promise.withResolvers<void>();

  const ctx = await setupTest({
    hook: async (_request, forward) => {
      await gate.promise;

      return forward();
    },
  });

  await ctx.createImp('dev');

  const starting = ctx.startMove('dev');

  await waitFor(async () => {
    const imp = await ctx.readImp('dev');

    expect(imp?.moveState).toBe('sending');
  });

  const waking = ctx.sourceApp.client.imps.start({ name: 'dev' });

  await expect(waking).rejects.toThrow();

  gate.resolve();

  await starting;
});

test.each([
  [
    401,
    'refused the call without a signed answer: it does not take moves over sets (upgrade it), or it does not trust this host',
  ],
  [404, 'does not take moves over sets: upgrade it'],
])(
  'it refuses a start to a peer that answers %i to the open call, names the peer, and leaves the imp stopped with no set or disk',
  async (status, message) => {
    const ctx = await setupTest({
      hook: (request, forward) =>
        request.url.endsWith('/move/open')
          ? Promise.resolve(new Response('not found', { status }))
          : forward(),
    });

    await ctx.createImp('dev');

    const starting = ctx.startMove('dev');

    await expect(starting).rejects.toThrow(`${ctx.targetIssuer} ${message}`);

    const imp = await ctx.readImp('dev');
    const sets = await ctx.readSets();
    const disks = await ctx.readSourceDisks();

    expect({ state: imp?.state, moveState: imp?.moveState, sets, disks }).toStrictEqual({
      state: 'stopped',
      moveState: null,
      sets: [],
      disks: [],
    });
  },
);

test('it refuses a ticket id that the peer chose and this host uses already, and leaves the imp stopped with no set or disk of its own', async () => {
  const opened: string[] = [];

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      const answer = await forward();

      if (!request.url.endsWith('/move/open')) {
        return answer;
      }

      const body: unknown = await answer.clone().json();

      const reply = MoveOpenReplySchema.parse(body);

      opened.push(reply.ticket);

      if (opened.length === 1) {
        return answer;
      }

      // the second open answers with the first ticket's id, under a secret of its own
      const [firstID] = (opened[0] ?? '').split('.');

      return hosts.signAnswer(
        Response.json({ ...reply, ticket: `${firstID ?? ''}.another-secret` }),
      );
    },
  });

  const first = await ctx.createImp('first');
  const second = await ctx.createImp('second');
  const started = await ctx.startMove('first');

  const starting = ctx.startMove('second');

  await expect(starting).rejects.toThrow(
    `${ctx.targetIssuer} chose a ticket id that this host uses already`,
  );

  const imp = await ctx.readImp('second');
  const sets = await ctx.readSets();
  const disks = await ctx.readSourceDisks();
  const sentFirst = await ctx.readSendTicket(first.id);
  const sentSecond = await ctx.readSendTicket(second.id);

  expect({
    state: imp?.state,
    moveState: imp?.moveState,
    sets,
    disks: disks.length,
    sentFirst: sentFirst?.id,
    sentSecond,
  }).toStrictEqual({
    state: 'stopped',
    moveState: null,
    sets: [{ name: `move/${started.ticketId}`, holder: `set:move/${started.ticketId}` }],
    disks: 1,
    sentFirst: started.ticketId,
    sentSecond: undefined,
  });
});

test('it refuses a reused ticket before the first start publishes or records it', async () => {
  const capture = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const offered: { id?: string } = {};
  let paused = false;

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) => {
        const storage = createXfsBackend({
          dataDir,
          now: Date.now,
          run: runCommand,
          cloneFile: (source, target) => {
            copyFileSync(source, target);

            return Promise.resolve();
          },
        });

        return {
          ...storage,
          captureArtifactDisk: async (key, id, signal) => {
            if (!paused) {
              paused = true;

              capture.resolve();

              await proceed.promise;
            }

            return storage.captureArtifactDisk(key, id, signal);
          },
        };
      },
    },
    hook: async (request, forward, hosts) => {
      const answer = await forward();

      if (!request.url.endsWith('/move/open')) {
        return answer;
      }

      const body: unknown = await answer.clone().json();

      const reply = MoveOpenReplySchema.parse(body);

      if (offered.id !== undefined) {
        return hosts.signAnswer(Response.json({ ...reply, ticket: `${offered.id}.second-secret` }));
      }

      const [id] = reply.ticket.split('.');

      invariant(typeof id === 'string');

      offered.id = id;

      return answer;
    },
  });

  const first = await ctx.createImp('first');
  const second = await ctx.createImp('second');

  const starting = ctx.startMove('first');

  await capture.promise;

  try {
    await expect(ctx.startMove('second')).rejects.toThrow('is in use by another start');
  } finally {
    proceed.resolve();
  }

  const started = await starting;
  const firstTicket = await ctx.readSendTicket(first.id);
  const secondTicket = await ctx.readSendTicket(second.id);
  const sets = await ctx.readSets();
  const disks = await ctx.readSourceDisks();

  expect({ first: firstTicket?.id, second: secondTicket, sets, disks: disks.length }).toStrictEqual(
    {
      first: started.ticketId,
      second: undefined,
      sets: [{ name: `move/${started.ticketId}`, holder: `set:move/${started.ticketId}` }],
      disks: 1,
    },
  );
});

test('it refuses a reply that picks a form of the disk this host did not offer, and leaves the imp stopped', async () => {
  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      const answer = await forward();

      if (!request.url.endsWith('/move/open')) {
        return answer;
      }

      const body: unknown = await answer.clone().json();

      const reply = MoveOpenReplySchema.parse(body);

      return hosts.signAnswer(Response.json({ ...reply, format: 'zfs-stream' }));
    },
  });

  await ctx.createImp('web');

  const starting = ctx.startMove('web');

  await expect(starting).rejects.toThrow(
    `${ctx.targetIssuer} picked zfs-stream, which this host did not offer`,
  );

  const imp = await ctx.readImp('web');

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'stopped',
    moveState: null,
  });
});

test('it refuses a start to a host that no longer trusts this one, and leaves it no ticket', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');
  await ctx.targetApp.client.hosts.untrust({ name: 'source' });

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow('does not trust this host');

  const imp = await ctx.readImp('dev');
  const tickets = await ctx.readReceived();

  expect({ moveState: imp?.moveState, tickets }).toStrictEqual({ moveState: null, tickets: [] });
});

test('it refuses an open call whose nonce the receiver saw before, and mints one ticket', async () => {
  const statuses: number[] = [];

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      if (!request.url.endsWith('/move/open')) {
        return forward();
      }

      const replayed = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: await request.clone().arrayBuffer(),
      });

      const first = await forward();
      const replay = await hosts.respond(replayed);

      statuses.push(first.status, replay.status);

      return first;
    },
  });

  await ctx.createImp('dev');
  await ctx.startMove('dev');

  const received = await ctx.readReceived();

  expect({ statuses, tickets: received.length }).toStrictEqual({
    statuses: [200, 401],
    tickets: 1,
  });
});

test.each([
  ['capture', 'createArtifact'],
  ['publish', 'publishSet'],
] as const)('it records the undo of the %s step before it calls %s', async (step, call) => {
  const ctx = await setupTest();

  await ctx.createImp('dev');
  await ctx.startMove('dev');

  const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

  invariant(typeof operation?.targetId === 'string');

  const imp = await readImpById(ctx.source.db, operation.targetId);

  invariant(imp);

  const ticket = await readOpenSendTicket(ctx.source.db, imp.id);

  invariant(ticket);

  const claims = createTestMoveClaims(ctx.source.db);

  await withImpTransaction(ctx.source.db, async (trx) => {
    await trx.deleteFrom('move_send_tickets').where('id', '=', ticket.id).execute();

    await claims.writeClaim(
      trx,
      imp,
      `leaving/${ticket.id}`,
      buildMoveStartClaimKey(operation.id, ticket.id),
    );
  });

  const calls: string[] = [];

  const moveStart = createSetMoveStart({
    claims: createTestMoveClaims(ctx.source.db),
    db: ctx.source.db,
    storage: ctx.source.storage,
    diskBudget: ctx.source.diskBudget,
    artifacts: {
      createArtifact: () => {
        calls.push('createArtifact');

        return Promise.reject(new Error('stop'));
      },
      holdArtifact: () => Promise.reject(new Error('stop')),
      waitForSeals: () => Promise.reject(new Error('stop')),
      commitStaged: () => Promise.reject(new Error('stop')),
      releaseArtifact: () => Promise.resolve(),
    },
    sets: {
      publishSet: () => {
        calls.push('publishSet');

        return Promise.reject(new Error('stop'));
      },
      releaseSet: () => Promise.resolve(),
    },
    maxCheckpoints: 4096,
    readParts: () => ({
      readNetnsTapMac: () => Promise.resolve(null),
      imps: {
        withImp: () => Promise.reject(new Error('the step locks no imp')),
        haltImp: () => Promise.reject(new Error('the step halts no imp')),
        readMoveOmissions: ctx.source.imps.readMoveOmissions,
        requireMovable: ctx.source.imps.requireMovable,
      },
      signer: { readIssuer: () => Promise.resolve(null) },
      peer: {
        signer: {
          issuer: 'host-a',
          sign: () => new Uint8Array(),
          readIssuer: () => Promise.resolve(null),
          now: () => 0,
        },
      },
      ranges: { isAllowed: () => false },
      requirePeerUrl: (url) => url,
      record: () => Promise.reject(new Error('the step records no ticket')),
      grants: { listGrantDetails: () => Promise.resolve([]) },
      egress: { readPolicy: () => Promise.resolve({ mode: 'none', allow: [] }) },
      config: ctx.source.config,
      dataDir: '/data',
      sleepMemory: { read: () => Promise.resolve(null) },
      readWarmHost: () => {
        throw new Error('the step reads no host facts');
      },
      now: () => 0,
    }),
    findRunner: () => {
      throw new Error('the step needs no runner');
    },
  });

  const running = moveStart.definition.steps
    .find((candidate) => candidate.name === step)
    ?.run({
      operationId: operation?.id ?? '',
      targetId: operation?.targetId ?? null,
      params: operation?.params,
      signal: new AbortController().signal,
      undoRecord: null,
      writeUndo: () => {
        calls.push('writeUndo');

        return Promise.resolve();
      },
    });

  await expect(running).rejects.toThrow('stop');

  expect(calls).toStrictEqual(['writeUndo', call]);
});

test('it leaves the imp stopped with no set and no disk when the publish step fails after the set is published', async () => {
  const ctx = await setupTest();

  await ctx.createImp('dev');

  // the set's index is written, and the move's publish step then fails at the commit of its end
  await runSql(
    ctx.source.db,
    "CREATE TRIGGER refuse_publish_end BEFORE UPDATE OF state ON operation_steps WHEN NEW.name = 'publish' AND NEW.state = 'succeeded' AND (SELECT kind FROM operations WHERE id = NEW.operation_id) = 'move-start' BEGIN SELECT RAISE(ABORT, 'no publish end'); END",
  );

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow();

  await runArtifactRetention(ctx.source);

  const [published] = await readOperationsOfKind(ctx.source.db, 'artifact-publish');
  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const holders = await ctx.readHolders();
  const disks = await ctx.readSourceDisks();

  expect({
    published: published?.state,
    state: imp?.state,
    moveState: imp?.moveState,
    sets,
    holders,
    disks,
  }).toStrictEqual({
    published: 'succeeded',
    state: 'stopped',
    moveState: null,
    sets: [],
    holders: [],
    disks: [],
  });
});

test.each([
  ['before', 'before-commit', 0],
  ['after', 'after-commit', 1],
] as const)(
  'it leaves the imp stopped with no set and no disk when impd restarts as the set index is written, %s its commit',
  async (_label, moment, setsAtCut) => {
    const killer = buildOperationKiller({ stopAt: 1, moment, table: 'set_indexes' });

    const ctx = await setupTest({ source: { wrapDatabase: killer.wrap } });

    await ctx.createImp('dev');

    ignoreRejection(
      ctx.startMove('dev'),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const atCut = await ctx.readSets();
    const [publishAtCut] = await readOperationsOfKind(ctx.source.db, 'artifact-publish');

    await ctx.source.restartImpd();
    await ctx.source.moves.waitForRecovery();

    await waitFor(async () => {
      const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

      expect(operation?.state).toBe('failed');
    });

    await runArtifactRetention(ctx.source);

    const imp = await ctx.readImp('dev');
    const sets = await ctx.readSets();
    const holders = await ctx.readHolders();
    const disks = await ctx.readSourceDisks();

    expect({
      atCut: atCut.length,
      publishStepAtCut: publishAtCut?.currentStep,
      state: imp?.state,
      moveState: imp?.moveState,
      sets,
      holders,
      disks,
    }).toStrictEqual({
      atCut: setsAtCut,
      publishStepAtCut: 'index',
      state: 'stopped',
      moveState: null,
      sets: [],
      holders: [],
      disks: [],
    });
  },
);

test.each([
  ['capture of the disk', 'captureArtifactDisk'],
  ['commit of the disk', 'renameArtifact'],
] as const)(
  'it leaves the imp stopped with no set and no disk when impd restarts during the %s',
  async (_label, parkedCall) => {
    const parking = { generation: 0, isArmed: false, isParked: false };

    const ctx = await setupTest({
      source: {
        createStorage: (dataDir) => {
          parking.generation += 1;

          const isFirstGeneration = parking.generation === 1;

          const backend = createXfsBackend({
            run: runCommand,
            now: Date.now,
            dataDir,
            cloneFile: (source, target) => {
              copyFileSync(source, target);

              return Promise.resolve();
            },
          });

          // the first impd hangs in the call, as a crash in it would leave it
          const park = async (call: string): Promise<void> => {
            if (!parking.isArmed || call !== parkedCall) {
              return;
            }

            if (isFirstGeneration) {
              parking.isParked = true;

              await new Promise<never>(() => {});
            }
          };

          // the next impd's commit is slow, so the move's undo is ready before the commit ends
          const storage = isFirstGeneration ? backend : buildSlowCommitStorage(backend, 300);

          return {
            ...backend,
            captureArtifactDisk: async (key, impId) => {
              await park('captureArtifactDisk');

              return backend.captureArtifactDisk(key, impId);
            },
            renameArtifact: async (from, to) => {
              await park('renameArtifact');

              return storage.renameArtifact(from, to);
            },
          };
        },
      },
    });

    await ctx.createImp('dev');

    parking.isArmed = true;

    const starting = ctx.startMove('dev');

    ignoreRejection(
      starting,
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await waitFor(() => {
      expect(parking.isParked).toBe(true);
    });

    await ctx.source.restartImpd();
    await ctx.source.moves.waitForRecovery();

    await runArtifactRetention(ctx.source);

    const imp = await ctx.readImp('dev');
    const sets = await ctx.readSets();
    const holders = await ctx.readHolders();
    const disks = await ctx.readSourceDisks();

    expect({ state: imp?.state, moveState: imp?.moveState, sets, holders, disks }).toStrictEqual({
      state: 'stopped',
      moveState: null,
      sets: [],
      holders: [],
      disks: [],
    });
  },
);

test('it unwinds a converted start before the send commits despite a matching finished ticket', async () => {
  const killer = buildOperationKiller({
    stopAt: 1,
    moment: 'before-commit',
    table: 'move_send_tickets',
  });

  const ctx = await setupTest({
    source: { openDatabase: openPreClaimConversionDatabase, wrapDatabase: killer.wrap },
  });

  const created = await ctx.createImp('dev');

  ignoreRejection(
    ctx.startMove('dev'),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  const setsAtCut = await ctx.readSets();
  const [atCut] = await readOperationsOfKind(ctx.source.db, 'move-start');

  invariant(atCut);

  const progress = z.object({ ticketId: z.string(), secretSha256: z.string() }).parse(atCut.result);

  await runSql(
    ctx.source.db,
    `INSERT INTO move_send_tickets
       (id,secret_sha256,imp_id,imp_name,peer_issuer,set_name,phase,issued_at,expires_at,done_at)
     VALUES (?,?,?,'dev',?,?,'committed',1,2,3)`,
    [
      progress.ticketId,
      progress.secretSha256,
      created.id,
      ctx.targetIssuer,
      `move/${progress.ticketId}`,
    ],
  );

  await runSql(ctx.source.db, "INSERT INTO move_send_outcomes VALUES (?,'moved',2)", [
    progress.ticketId,
  ]);

  const converted = await ctx.convertSending(created.id);

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  await waitFor(async () => {
    const [operation] = await readOperationsOfKind(ctx.source.db, 'move-start');

    expect(operation?.state).toBe('failed');
  });

  await runArtifactRetention(ctx.source);

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const holders = await ctx.readHolders();
  const disks = await ctx.readSourceDisks();
  const sent = await ctx.readSendTicket(created.id);
  const history = await runSql(ctx.source.db, 'SELECT ticket_id, imp_id FROM move_handovers');

  expect({
    owner: toClaimKey(converted?.claim),
    setsAtCut: setsAtCut.length,
    state: imp?.state,
    moveState: imp?.moveState,
    sets,
    holders,
    disks,
    sent,
    history,
  }).toStrictEqual({
    owner: { feature: 'moves', key: `starting-ticket/${atCut.id}/${progress.ticketId}` },
    setsAtCut: 1,
    state: 'stopped',
    moveState: null,
    sets: [],
    holders: [],
    disks: [],
    sent: undefined,
    history: [{ ticket_id: progress.ticketId, imp_id: created.id }],
  });
});

test('it starts a move of a sleeping imp: the imp keeps its memory, the set carries the memory, and the receiver reserves the sender slot', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_MOVE_SETS: 'true', IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const started = await ctx.startMove('dev');
  const imp = await ctx.readImp('dev');
  const [ticket] = await ctx.readReceived();

  const sleeps = await ctx.source.db
    .selectFrom('artifacts')
    .select('id')
    .where('kind', '=', 'sleep')
    .execute();

  const stored = await ctx.source.db
    .selectFrom('set_indexes')
    .select('index_json')
    .where('name', '=', `move/${started.ticketId}`)
    .executeTakeFirstOrThrow();

  const index = OciIndexSchema.parse(JSON.parse(stored.index_json));

  const header = MoveHeaderSchema.parse(
    JSON.parse(index.annotations[MOVE_HEADER_ANNOTATION] ?? ''),
  );

  expect({
    state: imp?.state,
    moveState: imp?.moveState,
    slot: ticket?.slot,
    isWarm: ticket?.warm !== null,
    headerSlot: header.warm?.move.slot,
    answers: header.warm?.answers,
    manifests: index.manifests.length,
    sleeps: sleeps.length,
  }).toStrictEqual({
    state: 'sleeping',
    moveState: 'sending',
    slot: created.slot,
    isWarm: true,
    headerSlot: created.slot,
    answers: [],
    manifests: 2,
    sleeps: 1,
  });
});

test('it carries the system drive in the set when the receiver lacks it, and holds it for the set', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_MOVE_SETS: 'true', IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const dev = await ctx.readImp('dev');

  invariant(dev, 'the imp was created');

  const identity = await readSleepMeta(ctx.source.db, dev.id);

  invariant(identity, 'the imp sleeps on memory');
  rmSync(buildSystemDrivePath(ctx.target.dataDir, identity.systemDrive), { force: true });

  const started = await ctx.startMove('dev');

  const artifacts = await ctx.source.db
    .selectFrom('artifacts')
    .select('kind')
    .where('kind', 'in', ['sleep', 'system-drive'])
    .orderBy('kind')
    .execute();

  const holders = await ctx.source.db
    .selectFrom('artifact_holders as h')
    .innerJoin('artifacts as a', 'a.id', 'h.artifact_id')
    .select('a.kind as kind')
    .where('h.holder', '=', `set:move/${started.ticketId}`)
    .orderBy('a.kind')
    .execute();

  expect({ artifacts: artifacts.map((row) => row.kind), holders }).toStrictEqual({
    artifacts: ['sleep', 'system-drive'],
    holders: [{ kind: 'move-disk' }, { kind: 'sleep' }, { kind: 'system-drive' }],
  });
});

test('it carries no drive when the receiver holds it already', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_MOVE_SETS: 'true', IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.startMove('dev');

  const artifacts = await ctx.source.db
    .selectFrom('artifacts')
    .select('kind')
    .where('kind', 'in', ['sleep', 'system-drive'])
    .orderBy('kind')
    .execute();

  expect(artifacts.map((row) => row.kind)).toStrictEqual(['sleep']);
});

test('it passes the receiver’s refusal of a warm move to the caller, and leaves the imp asleep and unmarked', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_MOVE_SETS: 'true', IMP_GUEST_NETNS: 'false' } },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow(
    /jail and a namespace[\s\S]*impz move --stop moves it cold/u,
  );

  const imp = await ctx.readImp('dev');
  const sets = await ctx.readSets();
  const tickets = await ctx.readReceived();
  const held = await ctx.readHolders();

  expect({ state: imp?.state, moveState: imp?.moveState, sets, tickets, held }).toStrictEqual({
    state: 'sleeping',
    moveState: null,
    sets: [],
    tickets: [],
    held: [],
  });
});

test('it refuses a sleeping imp that sits on a private network, naming the network, before it marks the imp', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: { env: { IMP_MOVE_SETS: 'true', IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' } },
  });

  await ctx.createImp('dev');
  await ctx.sourceApp.client.networks.create({ name: 'lan' });
  await ctx.sourceApp.client.networks.join({ name: 'dev', network: 'lan' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const starting = ctx.startMove('dev');

  await expect(starting).rejects.toThrow(
    /private networks \(lan\)[\s\S]*impz move --stop moves it cold/u,
  );

  const imp = await ctx.readImp('dev');

  expect({ state: imp?.state, moveState: imp?.moveState }).toStrictEqual({
    state: 'sleeping',
    moveState: null,
  });
});

test.each([
  { moment: 'before-commit', saved: { isMove: true } },
  { moment: 'after-commit', saved: {} },
] as const)(
  'it settles the stop child before undoing a move interrupted $moment',
  async (fixture) => {
    const killer = buildOperationKiller({
      moment: fixture.moment,
      stopAt: 1,
      step: { kind: 'imp.stop', name: 'stop' },
    });

    const ctx = await setupTest({ source: { wrapDatabase: killer.wrap } });
    const imp = await ctx.createImp('elm');

    await ctx.sourceApp.client.checkpoints.create({ name: 'elm', label: 'kept' });

    const moving = ctx.startMove('elm');

    ignoreRejection(moving, 'the daemon dies while stopping the source');

    await Promise.race([killer.stopped, moving]);

    const [move] = await readOperationsOfKind(ctx.source.db, 'move-start');
    const [child] = await readOperationsOfKind(ctx.source.db, 'imp.stop');

    invariant(child && move);

    expect(child.parentId).toBe(move.id);
    expect(move.steps[0]?.undoRecord).toStrictEqual({});

    await runSql(ctx.source.db, 'UPDATE operations SET params=json_patch(params, ?) WHERE id=?', [
      JSON.stringify(fixture.saved),
      child.id,
    ]);

    await ctx.source.restartImpd();
    await ctx.source.moves.waitForRecovery();

    await waitFor(async () => {
      const [ended] = await readOperationsOfKind(ctx.source.db, 'move-start');

      expect(ended?.state).toBe('failed');
    });

    const [stop] = await readOperationsOfKind(ctx.source.db, 'imp.stop');
    const source = await readImpById(ctx.source.db, imp.id);
    const staged = await ctx.source.storage.readArtifactKeys('new-');

    expect(stop).toMatchObject({ id: child.id, state: 'succeeded' });
    expect(source).toMatchObject({ state: 'stopped', vmId: null, moveState: null });
    expect(staged).toBeEmpty();
  },
);

test('it undoes a move whose stop parks and retries in the same daemon', async () => {
  const ctx = await setupTest();
  const source = await ctx.createImp('lime');

  await ctx.sourceApp.client.checkpoints.create({ name: 'lime', label: 'first' });

  ctx.source.db.sqlite.run(
    "CREATE TRIGGER wait_stop BEFORE UPDATE OF state ON imps WHEN new.state='stopped' BEGIN SELECT RAISE(ABORT,'stop delayed'); END",
  );

  await expect(ctx.startMove('lime')).rejects.toMatchObject({ code: 'PARKED' });

  await expect(ctx.source.moves.abort({ kind: 'name', name: 'lime' })).rejects.toMatchObject({
    code: 'CONFLICT',
  });

  const [move] = await readOperationsOfKind(ctx.source.db, 'move-start');
  const [stop] = await readOperationsOfKind(ctx.source.db, 'imp.stop');

  invariant(move && stop);

  expect(stop.parentId).toBe(move.id);

  ctx.source.db.sqlite.run('DROP TRIGGER wait_stop');
  ctx.source.advance(60_000);

  await waitFor(async () => {
    const [ended] = await readOperationsOfKind(ctx.source.db, 'imp.stop');

    expect(ended?.state).toBe('succeeded');
  });

  ctx.source.advance(60_000);

  await waitFor(async () => {
    const [ended] = await readOperationsOfKind(ctx.source.db, 'move-start');

    expect(ended?.state).toBe('failed');
    expect(ended?.error?.message).not.toContain('the mark ran with no target');
    expect(ended?.steps[0]?.undoneAt).toBeNumber();
  });

  const after = await readImpById(ctx.source.db, source.id);

  expect(after).toMatchObject({ state: 'stopped', moveState: null });

  const stages = await ctx.source.storage.readArtifactKeys('new-');

  expect(stages).toBeEmpty();
});

test('it reports VM_ALIVE when a move cannot stop its source', async () => {
  const ctx = await setupTest();

  await ctx.createImp('lime');

  ctx.source.fake.queue('stop', 'fail');

  await expect(ctx.startMove('lime')).rejects.toMatchObject({ code: 'VM_ALIVE' });

  const source = await ctx.readImp('lime');

  expect(source).toMatchObject({ state: 'error', moveState: null, vmId: expect.any(String) });
});
