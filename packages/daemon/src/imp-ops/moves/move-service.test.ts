import { expect, jest, onTestFinished, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { formatImpRef } from '@impz/api';
import type { MoveState } from '@impz/api';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { network } from '@impz/shared/test-utils/network';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { readSecret, removeCheckedGrant } from '../../platform/db/create-checked-grant';
import { listImages, readImageByDigest, readImageByName } from '../../platform/db/create-image';
import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import {
  listImps,
  readImpById,
  readImpByName,
  updateImpExposure,
  updateImpMove,
} from '../../platform/db/list-imps';
import { writeTokenRecord } from '../../platform/db/list-token-records';
import { MOVE_TRANSITIONS } from '../../platform/db/move-transitions';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import { readMoveSend, updateMoveSendStep } from '../../platform/db/read-move-send';
import { listMoveTickets, writeMoveTicket } from '../../platform/db/read-move-ticket';
import { requireLiveCredential } from '../../platform/db/require-live-credential';
import { writeGrant } from '../../platform/db/write-grant';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { buildSignedPeerRequest } from '../../test-utils/imp-ops/build-signed-peer-request';
import { buildStubOverlappingMove } from '../../test-utils/imp-ops/build-stub-overlapping-move';
import {
  SOURCE_PEER,
  TARGET_URL,
  createUbuntuImage,
  createZfsUbuntuImage,
  setupMoveHosts,
} from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import { makeStubDroppedCommit } from '../../test-utils/imp-ops/make-stub-dropped-commit';
import {
  buildJsonMoveFrame,
  makeStubMoveStreamRewrite,
} from '../../test-utils/imp-ops/make-stub-move-stream-rewrite';
import { makeStubOlderMoveTarget } from '../../test-utils/imp-ops/make-stub-older-move-target';
import { makeStubSwitchedStorageTarget } from '../../test-utils/imp-ops/make-stub-switched-storage-target';
import { buildMockGithubAppKey } from '../../test-utils/network/build-mock-github-app-key';
import { buildStubTailscale } from '../../test-utils/network/build-stub-tailscale';
import { createStubGithubAppEndpoint } from '../../test-utils/network/create-stub-github-app-endpoint';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImageLastUsed } from '../../test-utils/platform/seed-image-last-used';
import { seedImageSource } from '../../test-utils/platform/seed-image-source';
import { seedImpIdentityResetPending } from '../../test-utils/platform/seed-imp-identity-reset-pending';
import { seedImpMemory } from '../../test-utils/platform/seed-imp-memory';
import { seedImpMoveState } from '../../test-utils/platform/seed-imp-move-state';
import { buildStubStorageFaults } from '../../test-utils/vm/build-stub-storage-faults';
import { buildStubStoragePressure } from '../../test-utils/vm/build-stub-storage-pressure';
import { buildStubZfsStorage } from '../../test-utils/vm/build-stub-zfs-storage';
import { readSleepFiles } from '../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { buildImagePaths } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import {
  ReceiptSchema,
  buildReceipt,
  buildTicketHeader,
  readReceipt,
  readTicketHeader,
} from './build-ticket-header';
import { FileEndSchema, MOVE_FRAMES, MoveFileSchema, readJsonPayload } from './move-frames';
import { MOVE_FINISH_HEADER, MOVE_PART_HEADER, MoveHeaderSchema } from './move-header';

function setupTest(config: Readonly<MoveHostsOptions> = {}) {
  return setupMoveHosts(config);
}

test('it moves a stopped imp with its id, its checkpoint and its disk', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, 'hello');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, 'world');

  const status = await ctx.runMove('dev');
  const moved = await ctx.targetApp.client.imps.get({ name: 'dev' });
  const checkpoints = await ctx.targetApp.client.checkpoints.list({ name: 'dev' });
  const left = await readImpByName(ctx.source.db, 'dev');

  invariant(checkpoints[0]);

  const impDir = join(ctx.target.dataDir, 'imps', created.id);
  const disk = readFileSync(join(impDir, 'disk.ext4'), 'utf8');

  const checkpointPath = await ctx.target.storage.openPart(checkpoints[0].id, 'disk');

  const checkpointDisk = readFileSync(checkpointPath, 'utf8');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(moved).toMatchObject({ id: created.id, state: 'stopped' });
  expect(moved.move).toBeUndefined();
  expect(checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['one']);
  expect(disk).toStartWith('world');
  expect(checkpointDisk).toStartWith('hello');
  expect(left).toBeUndefined();
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it moves an imp of a project with its own egress policy beside a namesake that has none of its own', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const image = await ctx.source.images.resolveImage('ubuntu');

  await ctx.source.imps.createImp({
    name: 'pr-52',
    image,
    policy: { mode: 'none', allow: [] },
  });

  const forge = await ctx.source.imps.createImp({
    name: 'pr-52',
    image,
    project: 'forge',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  await ctx.sourceApp.client.imps.stop({ name: 'pr-52' });
  await ctx.sourceApp.client.imps.stop({ name: 'forge/pr-52' });

  const status = await ctx.runMove('forge/pr-52');

  const landed = await ctx.target.egress.readPolicy({
    kind: 'resolved',
    imp: { id: forge.id, project: 'forge', name: 'pr-52' },
  });

  const namesake = await readImpByName(ctx.source.db, 'pr-52');

  const left = await readImpByRef(ctx.source.db, {
    kind: 'name',
    project: 'forge',
    name: 'pr-52',
  });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(landed).toStrictEqual({ mode: 'box', allow: ['github.com'] });
  expect(namesake).toMatchObject({ name: 'pr-52', project: null });
  expect(left).toBeUndefined();
});

test('it moves an imp of a project that has no namesake without a project', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.source.imps.createImp({
    name: 'pr-52',
    image: await ctx.source.images.resolveImage('ubuntu'),
    project: 'forge',
    policy: { mode: 'box', allow: ['github.com'] },
  });

  await ctx.sourceApp.client.imps.stop({ name: 'forge/pr-52' });

  const status = await ctx.runMove('forge/pr-52');

  const left = await readImpByRef(ctx.source.db, {
    kind: 'name',
    project: 'forge',
    name: 'pr-52',
  });

  const landed = await readImpByRef(ctx.target.db, {
    kind: 'name',
    project: 'forge',
    name: 'pr-52',
  });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(left).toBeUndefined();
  expect(landed).toMatchObject({ name: 'pr-52', project: 'forge', moveState: null });
});

test('it starts the imp of a project again after a refused offer, and leaves its namesake stopped', async () => {
  const ctx = await setupTest({ hook: makeStubOlderMoveTarget('keepsPublicEgress') });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const image = await ctx.source.images.resolveImage('ubuntu');

  await ctx.source.imps.createImp({ name: 'pr-52', image });

  await ctx.source.imps.createImp({
    name: 'pr-52',
    image,
    project: 'forge',
    policy: { mode: 'public', allow: [] },
  });

  await ctx.sourceApp.client.imps.stop({ name: 'pr-52' });

  const status = await ctx.runMove('forge/pr-52', true);

  const forge = await readImpByRef(ctx.source.db, {
    kind: 'name',
    project: 'forge',
    name: 'pr-52',
  });

  const namesake = await readImpByName(ctx.source.db, 'pr-52');

  expect(status.error).toContain('predates the public egress policy');
  expect(forge).toMatchObject({ state: 'running', moveState: null });
  expect(namesake).toMatchObject({ state: 'stopped' });
});

test('it moves an imp with its owner and labels', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const owner = { iss: 'host:h1', sub: 'token:tok-1' };

  await ctx.source.imps.createImp({
    name: 'dev',
    image: await ctx.source.images.resolveImage('ubuntu'),
    owner,
    labels: { tier: 'web' },
  });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  const imp = await readImpByName(ctx.target.db, 'dev');

  expect(imp).toMatchObject({
    owner,
    project: null,
    labels: { tier: 'web' },
  });
});

test('it refuses to move an imp of a project to a host where another imp holds its host label, and writes no imp there', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.target.imps.createImp({
    name: 'web--forge',
    image: await ctx.target.images.resolveImage('ubuntu'),
  });

  await ctx.source.imps.createImp({
    name: 'web',
    image: await ctx.source.images.resolveImage('ubuntu'),
    project: 'forge',
  });

  await ctx.sourceApp.client.imps.stop({ name: 'forge/web' });

  const moving = ctx.runMove('forge/web');

  expect(moving).rejects.toThrow(
    'this host has imp web--forge, which holds the host label of forge/web',
  );

  await Promise.allSettled([moving]);

  const held = await listImps(ctx.target.db);

  expect(held.map((imp) => imp.name)).toStrictEqual(['web--forge']);
});

test.each([
  { project: 'Forge', name: 'pr-52' },
  { project: 'fo', name: 'pr-52' },
  { project: 'forge', name: 'pr' },
  { project: 'forge', name: 'p--r' },
])('it refuses a header that puts $name in project $project, and writes no imp', async (row) => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(frame.type, {
          ...header,
          imp: { ...header.imp, name: row.name, project: row.project },
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.source.imps.createImp({
    name: 'pr-52',
    image: await ctx.source.images.resolveImage('ubuntu'),
    project: 'forge',
  });

  await ctx.sourceApp.client.imps.stop({ name: 'forge/pr-52' });

  const status = await ctx.runMove('forge/pr-52');
  const held = await listImps(ctx.target.db);

  expect(status.error).toContain("the stream's header is not valid");
  expect(held).toStrictEqual([]);
});

test('it lands an imp from a header with no owner, project or labels with none of them', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));
        const { owner: _owner, project: _project, labels: _labels, ...imp } = header.imp;

        return buildJsonMoveFrame(frame.type, { ...header, imp });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.source.imps.createImp({
    name: 'dev',
    image: await ctx.source.images.resolveImage('ubuntu'),
    owner: { iss: 'host:h1', sub: 'token:tok-1' },
    labels: { tier: 'web' },
  });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  const imp = await readImpByName(ctx.target.db, 'dev');

  expect({ owner: imp?.owner, project: imp?.project, labels: imp?.labels }).toStrictEqual({
    owner: null,
    project: null,
    labels: {},
  });
});

test('it logs a finished move under move with the imp and the target', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const lines = captureImpdLogs();

  await ctx.runMove('dev');

  expect(lines).toContain(
    'INFO impd.move imp=dev committed on http://100.100.0.2:7070; the copy here is gone',
  );

  expect(lines).toContain('INFO impd.move imp=dev committed; it lives here now');
});

test('it refuses a start of a marked imp with MOVING and a retry after 30 s', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(ctx.sourceApp.client.imps.start({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
    cause: { response: { status: 409 } },
    data: { retryAfterS: 30 },
  });
});

test('it refuses a destroy of a marked imp with MOVING', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(ctx.sourceApp.client.imps.destroy({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
    cause: { response: { status: 409 } },
    data: { retryAfterS: 30 },
  });
});

test('it refuses a disk resize of a marked imp with MOVING', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(
    ctx.sourceApp.client.imps.resizeDisk({ name: 'dev', diskMib: 2048 }),
  ).rejects.toMatchObject({
    code: 'MOVING',
    cause: { response: { status: 409 } },
    data: { retryAfterS: 30 },
  });
});

test('it refuses a checkpoint of a marked imp with MOVING', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(ctx.sourceApp.client.checkpoints.create({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
    cause: { response: { status: 409 } },
    data: { retryAfterS: 30 },
  });
});

test('it answers a raw start of a marked imp with 409 and a Retry-After header', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const raw = await ctx.source.impd.api.app.handle(
    new Request('http://impd.test/rpc/imps/start', {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { name: 'dev' } }),
    }),
  );

  expect(raw.status).toBe(409);
  expect(raw.headers.get('retry-after')).toBe('30');
});

test('it lists a prepared imp as sending', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const listed = await ctx.sourceApp.client.imps.get({ name: 'dev' });

  expect(listed.move).toBe('sending');
});

test('it lets an imp start again once an abort before the stream undoes its mark', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });
  await ctx.sourceApp.client.moves.abort({ name: 'dev' });

  const started = await ctx.sourceApp.client.imps.start({ name: 'dev' });

  expect(started.state).toBe('running');
  expect(ctx.commits).toStrictEqual([]);
});

test('it refuses to move a public imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await updateImpExposure(ctx.source.db, created.id, { auth: 'none', user: null, hash: null });

  expect(ctx.sourceApp.client.moves.prepare({ name: 'dev' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('it fails the move of an imp that names no image artifact, and leaves the imp on its host', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await runSql(ctx.source.db, 'UPDATE imps SET image_artifact_id = NULL WHERE name = ?', ['dev']);

  const moving = ctx.runMove('dev');

  expect(moving).rejects.toThrow();

  await moving.catch(() => null);

  const left = await readImpByName(ctx.source.db, 'dev');

  expect(left?.name).toBe('dev');
});

test('it refuses an unexpose of a marked imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(ctx.sourceApp.client.imps.unexpose({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it writes no exposure change to a marked imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const written = await updateImpExposure(ctx.source.db, created.id, {
    auth: 'none',
    user: null,
    hash: null,
  });

  expect(written).toBeUndefined();
});

test('it refuses to move a running imp without stop', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  expect(ctx.sourceApp.client.moves.prepare({ name: 'dev' })).rejects.toMatchObject({
    code: 'INVALID_STATE',
  });
});

test('it stops a running imp that a prepare with stop marks', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev', stop: true });

  const imp = await ctx.sourceApp.client.imps.get({ name: 'dev' });

  expect(imp).toMatchObject({ state: 'stopped', move: 'sending' });
});

test('it leaves the source unmarked and the target empty when the receipt is not signed with the ticket', async () => {
  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      const response = await forward();

      if (request.headers.get(MOVE_FINISH_HEADER) !== '1') {
        return response;
      }

      const answer: unknown = await response.json();

      const receipt = ReceiptSchema.parse(answer);

      return hosts.signAnswer(Response.json({ ...receipt, mac: '00'.repeat(32) }));
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const lines = captureImpdLogs();

  const status = await ctx.runMove('dev');
  const source = await readImpByName(ctx.source.db, 'dev');
  const target = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('the receipt is not signed with this ticket');
  expect(source?.moveState).toBeNull();
  expect(target).toBeUndefined();
  expect(lines).toContain('INFO impd.move imp=dev aborted by the source');
});

test('it logs a staged imp on the target that the abort of a failed receive cannot remove', async () => {
  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      const response = await forward();

      if (request.headers.get(MOVE_FINISH_HEADER) !== '1') {
        return response;
      }

      const answer: unknown = await response.json();

      const receipt = ReceiptSchema.parse(answer);

      return hosts.signAnswer(Response.json({ ...receipt, mac: '00'.repeat(32) }));
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await runSql(
    ctx.target.db,
    `CREATE TRIGGER keep_imps BEFORE DELETE ON imps
    BEGIN SELECT RAISE(ABORT, 'imp rows kept'); END`,
  );

  const lines = captureImpdLogs();

  await ctx.runMove('dev');

  expect(lines).toContain('WARNING impd.move imp=dev a failed receive left the imp: imp rows kept');
});

test('it leaves the source unmarked when a signed receipt does not match what was sent', async () => {
  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      const response = await forward();

      const secret = readTicketHeader(request)?.secret;

      if (request.headers.get(MOVE_FINISH_HEADER) !== '1' || secret === undefined) {
        return response;
      }

      const answer: unknown = await response.json();

      const body = readReceipt(ReceiptSchema.parse(answer), secret);

      invariant(body);

      const files = body.files.map((file) => ({ ...file, sha256: '0'.repeat(64) }));

      return hosts.signAnswer(Response.json(buildReceipt({ ...body, files }, secret)));
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const source = await readImpByName(ctx.source.db, 'dev');

  expect(status.error).toContain('the receipt does not match what was sent');
  expect(source?.moveState).toBeNull();
});

test('it records no received digest for a sent image when the receipt does not match what was sent', async () => {
  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      const response = await forward();

      const secret = readTicketHeader(request)?.secret;

      if (request.headers.get(MOVE_FINISH_HEADER) !== '1' || secret === undefined) {
        return response;
      }

      const answer: unknown = await response.json();

      const body = readReceipt(ReceiptSchema.parse(answer), secret);

      invariant(body);

      const files = body.files.map((file) => ({ ...file, sha256: '0'.repeat(64) }));

      return hosts.signAnswer(Response.json(buildReceipt({ ...body, files }, secret)));
    },
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const sent = await readImageByName(ctx.target.db, 'ubuntu');
  const image = await readImageByName(ctx.source.db, 'ubuntu');

  invariant(image);

  expect(status.error).toContain('the receipt does not match what was sent');
  expect(sent).toBeDefined();
  expect(image.receivedDigest).toBeNull();
});

test('it ends a send to a target that is gone with the mark on, and says the abort went unconfirmed', async () => {
  const ctx = await setupTest({
    hook: (request, forward) => {
      if (request.url.endsWith('/move/receive') || request.url.endsWith('/move/abort')) {
        return Promise.reject(new TypeError('Unable to connect'));
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const source = await readImpByName(ctx.source.db, 'dev');

  expect(status.state).toBe('sending');
  expect(status.error).toContain('the target did not confirm the abort');
  expect(source?.moveState).toBe('sending');
});

test('it ends a move whose target sends no answer to a part within an hour', async () => {
  const clock = createFakeClock();
  const partHeld = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    startPeerDeadline: clock.schedule,

    hook: (request, forward) => {
      if (request.headers.get(MOVE_PART_HEADER) !== '0') {
        return forward();
      }

      const aborted = Promise.withResolvers<Response>();

      request.signal.addEventListener('abort', () => {
        aborted.reject(request.signal.reason);
      });

      partHeld.resolve(undefined);

      return aborted.promise;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const moved = ctx.runMove('dev');

  await partHeld.promise;

  expect(clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(clock);

  fireNextTimer(clock);

  const status = await moved;

  expect(pendingMs).toBe(3_600_000);
  expect(status.error).toContain('/move/receive: the target sent no answer in 60 minutes');
});

test('it ends a move whose target sends no answer to the finish within an hour', async () => {
  const clock = createFakeClock();
  const finishHeld = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    startPeerDeadline: clock.schedule,

    hook: (request, forward) => {
      if (request.headers.get(MOVE_FINISH_HEADER) !== '1') {
        return forward();
      }

      const aborted = Promise.withResolvers<Response>();

      request.signal.addEventListener('abort', () => {
        aborted.reject(request.signal.reason);
      });

      finishHeld.resolve(undefined);

      return aborted.promise;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const moved = ctx.runMove('dev');

  await finishHeld.promise;

  expect(clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(clock);

  fireNextTimer(clock);

  const status = await moved;

  expect(pendingMs).toBe(3_600_000);
  expect(status.error).toContain('/move/receive: the target sent no answer in 60 minutes');
});

test('it keeps both copies when the target sends no answer to the commit within ten minutes', async () => {
  const clock = createFakeClock();
  const commitHeld = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    startPeerDeadline: clock.schedule,

    hook: (request, forward) => {
      if (!request.url.endsWith('/move/commit')) {
        return forward();
      }

      const aborted = Promise.withResolvers<Response>();

      request.signal.addEventListener('abort', () => {
        aborted.reject(request.signal.reason);
      });

      commitHeld.resolve(undefined);

      return aborted.promise;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const moved = ctx.runMove('dev');

  await commitHeld.promise;

  expect(clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(clock);

  fireNextTimer(clock);

  const status = await moved;
  const source = await readImpByName(ctx.source.db, 'dev');

  expect(pendingMs).toBe(600_000);
  expect(status.error).toContain('/move/commit: the target sent no answer in 10 minutes');
  expect(source?.moveState).toBe('moved');
});

test('it ends a move whose target sends no answer to the offer within ten minutes', async () => {
  const clock = createFakeClock();
  const offerHeld = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    startPeerDeadline: clock.schedule,

    hook: (request, forward) => {
      if (!request.url.endsWith('/move/offer')) {
        return forward();
      }

      const aborted = Promise.withResolvers<Response>();

      request.signal.addEventListener('abort', () => {
        aborted.reject(request.signal.reason);
      });

      offerHeld.resolve(undefined);

      return aborted.promise;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const moved = ctx.runMove('dev');

  await offerHeld.promise;

  expect(clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(clock);

  fireNextTimer(clock);

  const status = await moved;

  expect(pendingMs).toBe(600_000);
  expect(status.error).toContain('/move/offer: the target sent no answer in 10 minutes');
});

test('it keeps the mark when the target sends no answer to the abort within ten minutes', async () => {
  const clock = createFakeClock();
  const abortHeld = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    startPeerDeadline: clock.schedule,

    hook: (request, forward) => {
      if (request.url.endsWith('/move/receive')) {
        return Promise.reject(new TypeError('Unable to connect'));
      }

      if (!request.url.endsWith('/move/abort')) {
        return forward();
      }

      const aborted = Promise.withResolvers<Response>();

      request.signal.addEventListener('abort', () => {
        aborted.reject(request.signal.reason);
      });

      abortHeld.resolve(undefined);

      return aborted.promise;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const moved = ctx.runMove('dev');

  await abortHeld.promise;

  expect(clock.countPending()).toBe(1);

  const pendingMs = readNextDelayMs(clock);

  fireNextTimer(clock);

  const status = await moved;
  const source = await readImpByName(ctx.source.db, 'dev');

  expect(pendingMs).toBe(600_000);
  expect(status.error).toContain('the target did not confirm the abort');
  expect(source?.moveState).toBe('sending');
});

test('it reports no error for a failed send while its abort still goes', async () => {
  const abortReached = Promise.withResolvers<undefined>();
  const abortRelease = Promise.withResolvers<undefined>();
  const sendEnded = { wait: (): Promise<unknown> => Promise.resolve() };

  onTestFinished(() => {
    abortRelease.resolve(undefined);

    return sendEnded.wait();
  });

  const ctx = await setupTest({
    hook: async (request, forward) => {
      if (request.url.endsWith('/move/abort')) {
        abortReached.resolve(undefined);

        await abortRelease.promise;

        throw new TypeError('Unable to connect');
      }

      if (request.url.endsWith('/move/receive')) {
        throw new TypeError('Unable to connect');
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024 * 1024,
  });

  await ctx.sourceApp.client.moves.send({
    peer: ctx.targetIssuer,
    name: 'dev',
    to: ticket.peerUrl,
    ticket: ticket.ticket,
  });

  sendEnded.wait = () => ctx.waitForMove('dev');

  await abortReached.promise;

  const during = await ctx.sourceApp.client.moves.status({ name: 'dev' });

  expect(during).toMatchObject({ isDone: false, error: null });
});

test('it keeps both copies marked when the commit is lost after the receipt', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const source = await readImpByName(ctx.source.db, 'dev');
  const target = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('dropped the commit');
  expect(source?.moveState).toBe('moved');
  expect(target?.moveState).toBe('receiving');
});

test('it refuses a start on the target of a copy whose commit was lost', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  expect(ctx.targetApp.client.imps.start({ name: 'dev' })).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it commits on resume after a lost commit, and the source copy goes', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const failed = await ctx.runMove('dev');
  const resumed = await ctx.sourceApp.client.moves.resume({ peer: ctx.targetIssuer, name: 'dev' });
  const source = await readImpByName(ctx.source.db, 'dev');
  const target = await readImpByName(ctx.target.db, 'dev');

  expect(failed.error).toContain('dropped the commit');
  expect(resumed.isDone).toBe(true);
  expect(source).toBeUndefined();
  expect(target?.moveState).toBeNull();
});

test.each([
  ['request', 'dropped the commit'],
  ['answer', 'dropped the answer'],
] as const)(
  'it commits once after a restart between the stored receipt and the move mark, with the %s lost',
  async (drops, dropped) => {
    const ctx = await setupTest({ hook: makeStubDroppedCommit({ drops }) });

    await createUbuntuImage(ctx.source);
    await createUbuntuImage(ctx.target);

    const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

    await ctx.sourceApp.client.imps.stop({ name: 'dev' });

    const failed = await ctx.runMove('dev');
    const send = await readMoveSend(ctx.source.db, created.id);

    await seedImpMoveState(ctx.source, created.id, 'sending');

    await ctx.source.restartImpd();
    await ctx.source.moves.waitForRecovery();

    const source = await readImpByName(ctx.source.db, 'dev');
    const target = await readImpByName(ctx.target.db, 'dev');

    expect(failed.error).toContain(dropped);
    expect(send?.step).toBe('sent');
    expect(source).toBeUndefined();
    expect(target?.moveState).toBeNull();
    expect(ctx.commits).toStrictEqual(['dev']);
  },
);

test('it reports the commit on the target once when a commit whose answer was lost resumes', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit({ drops: 'answer' }) });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const failed = await ctx.runMove('dev');
  const resumed = await ctx.sourceApp.client.moves.resume({ peer: ctx.targetIssuer, name: 'dev' });

  expect(failed.error).toContain('dropped the answer');
  expect(resumed.isDone).toBe(true);
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it destroys the source copy on an abort after the target committed', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit({ drops: 'answer' }) });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const failed = await ctx.runMove('dev');
  const aborted = await ctx.sourceApp.client.moves.abort({ name: 'dev' });
  const source = await readImpByName(ctx.source.db, 'dev');
  const target = await ctx.targetApp.client.imps.get({ name: 'dev' });

  expect(failed.error).toContain('dropped the answer');
  expect(aborted.isDone).toBe(true);
  expect(source).toBeUndefined();
  expect(target.move).toBeUndefined();
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it refuses a ticket in the URL in place of the header', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const response = await ctx.target.moves.respond(
    new Request(`${TARGET_URL}/move/receive?ticket=${ticket.ticket}`, {
      method: 'POST',
      body: new Uint8Array([9, 0, 0, 0, 0]),
    }),
    SOURCE_PEER,
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(401);

  expect(body).toStrictEqual({
    defined: false,
    code: 'UNAUTHORIZED',
    message: 'the request carries no signature',
    error: 'the request carries no signature',
  });
});

test.each([
  ['{id}.not-the-secret', 'unknown move ticket'],
  ['not-the-id.{secret}', 'unknown move ticket'],
  ['{id}.{secret}.more', 'no move ticket in the Imp-Move-Ticket header'],
  ['{id}', 'no move ticket in the Imp-Move-Ticket header'],
  ['{id}.', 'no move ticket in the Imp-Move-Ticket header'],
  ['.{secret}', 'no move ticket in the Imp-Move-Ticket header'],
])('it refuses the forged ticket %s with %p', async (template, error) => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const [id = '', secret = ''] = ticket.ticket.split('.');
  const forged = template.replace('{id}', id).replace('{secret}', secret);

  const response = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
      headers: buildTicketHeader(forged),
      body: new Uint8Array([9, 0, 0, 0, 0]),
    }),
    SOURCE_PEER,
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(401);

  expect(body).toStrictEqual({
    defined: false,
    code: 'UNAUTHORIZED',
    message: error,
    error,
  });
});

test('it refuses a stream from off the tailnet', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const response = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
      headers: buildTicketHeader(ticket.ticket),
      body: new Uint8Array([9, 0, 0, 0, 0]),
    }),
    '192.168.1.5',
  );

  expect(response.status).toBe(403);
});

test('it takes the first part of a stream from the tailnet', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const response = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
      headers: buildTicketHeader(ticket.ticket),
      body: new Uint8Array([9, 0, 0, 0, 0]),
    }),
    SOURCE_PEER,
  );

  expect(response.status).toBe(202);
});

test('it refuses a second stream on a ticket', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
      headers: buildTicketHeader(ticket.ticket),
      body: new Uint8Array([9, 0, 0, 0, 0]),
    }),
    SOURCE_PEER,
  );

  const second = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
      headers: buildTicketHeader(ticket.ticket),
      body: new Uint8Array([9, 0, 0, 0, 0]),
    }),
    SOURCE_PEER,
  );

  const body: unknown = await second.json();

  expect(second.status).toBe(409);

  expect(body).toStrictEqual({
    defined: false,
    code: 'CONFLICT',
    message: 'the move ticket was used for a stream already',
    error: 'the move ticket was used for a stream already',
  });
});

test('it refuses a part that comes before the first', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const response = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
      headers: { ...buildTicketHeader(ticket.ticket), [MOVE_PART_HEADER]: '1' },
      body: new Uint8Array([9, 0, 0, 0, 0]),
    }),
    SOURCE_PEER,
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(409);

  expect(body).toStrictEqual({
    defined: false,
    code: 'CONFLICT',
    message: 'part 1 is out of order',
    error: 'part 1 is out of order',
  });
});

test('it refuses a finish for a ticket with no stream', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const response = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
      headers: { ...buildTicketHeader(ticket.ticket), [MOVE_FINISH_HEADER]: '1' },
    }),
    SOURCE_PEER,
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(409);

  expect(body).toStrictEqual({
    defined: false,
    code: 'CONFLICT',
    message: 'no stream to finish for this ticket',
    error: 'no stream to finish for this ticket',
  });
});

test('it refuses a commit for a ticket with no receipt', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1024,
  });

  const response = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/commit`, {
      headers: buildTicketHeader(ticket.ticket),
    }),
    SOURCE_PEER,
  );

  const body: unknown = await response.json();

  expect(response.status).toBe(409);

  expect(body).toStrictEqual({
    defined: false,
    code: 'CONFLICT',
    message: 'nothing to commit: no receipt for this ticket',
    error: 'nothing to commit: no receipt for this ticket',
  });
});

test('it refuses a ticket for a name the target has', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.target);

  await ctx.targetApp.client.imps.create({ name: 'taken', image: 'ubuntu' });

  expect(
    ctx.targetApp.client.moves.receive({ from: ctx.sourceIssuer, name: 'taken', bytes: 1 }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('it keeps the retry session of a ticket when the timer of a refused stream fires', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1,
  });

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const send = (part: number, body: Uint8Array) =>
    ctx.target.moves.respond(
      new Request(`${TARGET_URL}/move/receive`, {
        method: 'POST',
        headers: { ...buildTicketHeader(ticket.ticket), [MOVE_PART_HEADER]: String(part) },
        body,
      }),
      SOURCE_PEER,
    );

  // a header frame whose JSON is not a header: refused, so the ticket is free again
  const refusedHeader = new Uint8Array([MOVE_FRAMES.header, 0, 0, 0, 2, 123, 125]);

  await send(0, refusedHeader);

  await waitFor(async () => {
    const tickets = await listMoveTickets(ctx.target.db);

    expect(tickets.map((row) => row.stream_used_at)).toStrictEqual([null]);
  });

  // the retry opens a session and stays inside its first frame
  await send(0, new Uint8Array([MOVE_FRAMES.header, 0, 0]));

  jest.advanceTimersByTime(61_000);

  const next = await send(1, new Uint8Array([0]));

  expect(next.status).not.toBe(409);
});

test('it refuses a stream that starts past its ticket window', async () => {
  const ctx = await setupTest();

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 1,
  });

  ctx.target.advance(11 * 60 * 1000);

  const late = await ctx.target.moves.respond(
    buildSignedPeerRequest(ctx.source, `${TARGET_URL}/move/receive`, {
      headers: buildTicketHeader(ticket.ticket),
      body: new Uint8Array([1]),
      now: ctx.target.now,
    }),
    SOURCE_PEER,
  );

  const body: unknown = await late.json();

  expect(late.status).toBe(410);

  expect(body).toStrictEqual({
    defined: false,
    code: 'GONE',
    message: 'the move ticket expired before its stream started',
    error: 'the move ticket expired before its stream started',
  });
});

test('it cuts off a stream longer than its ticket and leaves nothing on the target', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: 3,
  });

  await ctx.sourceApp.client.moves.send({
    peer: ctx.targetIssuer,
    name: 'dev',
    to: ticket.peerUrl,
    ticket: ticket.ticket,
  });

  const status = await ctx.waitForMove('dev');
  const target = await readImpByName(ctx.target.db, 'dev');
  const source = await readImpByName(ctx.source.db, 'dev');

  expect(status.error).toContain('the stream is longer than its ticket allows');
  expect(target).toBeUndefined();
  expect(source?.moveState).toBeNull();
});

test('it refuses a peer URL off the tailnet before any byte goes', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(
    ctx.sourceApp.client.moves.send({
      peer: ctx.targetIssuer,
      name: 'dev',
      to: 'http://192.168.1.5:7070',
      ticket: 'a.b',
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it refuses a peer URL that names a host before any byte goes', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(
    ctx.sourceApp.client.moves.send({
      peer: ctx.targetIssuer,
      name: 'dev',
      to: 'http://imp-b:7070',
      ticket: 'a.b',
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it files the image a target lacks under the digest of what arrived', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const image = await readImageByName(ctx.target.db, 'ubuntu');

  invariant(image);

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(image.digest).toStartWith('sha256:');
  expect(image.digest).not.toBe('sha256:ubuntu');

  const rootfsPath = await ctx.target.storage.openPart(image.storageKey, 'disk');

  const rootfs = readFileSync(rootfsPath);

  expect(rootfs.toString()).toStartWith('rootfs');
});

test('it sends no image on a move back to a host that holds it, and the imp keeps its image row there', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const original = await readImageByName(ctx.source.db, 'ubuntu');

  invariant(original);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  const status = await ctx.runMoveBack('dev');
  const tickets = await listMoveTickets(ctx.source.db);
  const back = await readImpByName(ctx.source.db, 'dev');
  const images = await listImages(ctx.source.db);

  const text = tickets[0]?.receipt;

  invariant(typeof text === 'string');

  const receipt = ReceiptSchema.parse(JSON.parse(text));

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(JSON.parse(receipt.body)).toMatchObject({ files: [{ kind: 'disk' }] });
  expect(back?.imageArtifactId).toBe(original.id);
  expect(images.map((image) => image.name)).toStrictEqual(['ubuntu']);
});

test('it files an image whose rootfs ends in zero blocks under one digest on every hop', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  writeFileSync(
    buildImagePaths(ctx.source.dataDir, 'sha256:ubuntu').rootfs,
    Buffer.concat([Buffer.from('rootfs'), Buffer.alloc(3 * 1024 * 1024 - 6)]),
  );

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.sourceApp.client.images.delete({ name: 'ubuntu' });

  await runArtifactRetention(ctx.source);

  const status = await ctx.runMoveBack('dev');
  const there = await readImageByName(ctx.target.db, 'ubuntu');
  const back = await readImageByName(ctx.source.db, 'ubuntu');

  invariant(there);
  invariant(back);

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(back.digest).toBe(there.digest);
});

test('it files a received image under the digest of what arrived, and records the digest the source sent', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(frame.type, {
          ...header,
          image: { ...header.image, digest: 'sha256:pulled', receivedDigest: 'sha256:claimed' },
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const image = await readImageByName(ctx.target.db, 'ubuntu');
  const sent = await readImageByDigest(ctx.target.db, ['sha256:pulled']);
  const claimed = await readImageByDigest(ctx.target.db, ['sha256:claimed']);

  invariant(image);

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(image.digest).not.toBe('sha256:pulled');
  expect(image.receivedDigest).toBe('sha256:pulled');
  expect(sent?.id).toBe(image.id);
  expect(claimed).toBeUndefined();
});

test('it sends the image header in the format a host from before artifacts reads', async () => {
  const headers: unknown[] = [];

  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) => {
      for (const frame of frames) {
        if (frame.type === MOVE_FRAMES.header) {
          headers.push(readJsonPayload(frame.payload));
        }
      }

      return frames;
    }),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  expect(headers).toStrictEqual([
    expect.objectContaining({
      version: 1,
      image: {
        name: 'ubuntu',
        ref: expect.toBeString(),
        digest: 'sha256:ubuntu',
        receivedDigest: null,
        sizeBytes: expect.toBeNumber(),
        source: 'oci',
        sourceImp: null,
        arch: readHostGuestArch(),
        isIncluded: true,
      },
    }),
  ]);
});

test('it files the image of a header from a host that sends no received digest, no architecture and no cloned digest', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));
        const { clonedDigest: _cloned, ...imp } = header.imp;

        // The header a host from before artifacts sends: wire version 1, an image of the fields
        // that host knew, and no warm part.
        return buildJsonMoveFrame(frame.type, {
          version: 1,
          imp,
          image: {
            name: header.image.name,
            ref: header.image.ref,
            digest: header.image.digest,
            sizeBytes: header.image.sizeBytes,
            source: header.image.source,
            sourceImp: header.image.sourceImp,
            isIncluded: header.image.isIncluded,
          },
          checkpoints: header.checkpoints,
          streams: header.streams,
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const image = await readImageByName(ctx.target.db, 'ubuntu');
  const sent = await readImageByDigest(ctx.target.db, ['sha256:ubuntu']);

  invariant(image);

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(image.arch).toBe(readHostGuestArch());
  expect(sent?.id).toBe(image.id);
});

test('it refuses a move whose image is of another architecture than the target boots, and files no image', async () => {
  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(frame.type, {
          ...header,
          image: { ...header.image, arch: other },
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain(
    `image ubuntu is for ${other}, and this host boots ${host} guests`,
  );

  const image = await readImageByName(ctx.target.db, 'ubuntu');

  expect(image).toBeUndefined();
});

test('it lands a moved imp with the digest it cloned from', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await runSql(ctx.source.db, 'UPDATE imps SET image_digest = ? WHERE id = ?', [
    'sha256:older',
    created.id,
  ]);

  const status = await ctx.runMove('dev');
  const landed = await readImpByName(ctx.target.db, 'dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(landed?.imageDigest).toBe('sha256:older');
});

test('it lands an imp from a source that sends no cloned digest with its image’s digest', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));
        const { clonedDigest: _dropped, ...imp } = header.imp;

        return buildJsonMoveFrame(frame.type, { ...header, imp });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await runSql(ctx.source.db, 'UPDATE imps SET image_digest = ? WHERE id = ?', [
    'sha256:older',
    created.id,
  ]);

  const status = await ctx.runMove('dev');
  const landed = await readImpByName(ctx.target.db, 'dev');
  const image = await readImageByName(ctx.target.db, 'ubuntu');

  invariant(image);

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(landed?.imageDigest).toBe(image.digest);
});

test('it reads the image a move sends when an overlapping move installs that image first', async () => {
  const overlap = buildStubOverlappingMove();

  const ctx = await setupTest({ hook: overlap.hook });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'zero', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.create({ name: 'one', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.create({ name: 'two', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'zero' });
  await ctx.sourceApp.client.imps.stop({ name: 'one' });
  await ctx.sourceApp.client.imps.stop({ name: 'two' });
  await ctx.runMove('zero');
  await ctx.targetApp.client.imps.destroy({ name: 'zero' });
  await ctx.targetApp.client.images.delete({ name: 'ubuntu' });

  overlap.arm(() => ctx.runMove('two'));

  const status = await ctx.runMove('one');
  const one = await readImpByName(ctx.target.db, 'one');
  const two = await readImpByName(ctx.target.db, 'two');
  const images = await listImages(ctx.target.db);

  invariant(one);

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(two?.imageArtifactId).toBe(one.imageArtifactId);
  expect(images.map((image) => image.name)).toStrictEqual(['ubuntu']);
});

test('it refuses a data frame that goes back over the data before it', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.flatMap((frame, index) =>
        index === 2 && frame.type === MOVE_FRAMES.data ? [frame, frame] : [frame],
      ),
    ),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('image-rootfs: a DATA frame out of order');
});

test('it keeps an old image the target has by digest when an eviction reaches the stream as it picks the image', async () => {
  const gate = buildQueryGate('sha256:web-1111111');

  onTestFinished(() => {
    gate.release();
  });

  // the offer records a use too, so the image ages again between the offer and the stream
  const beforeStream = { run: (): Promise<unknown> => Promise.resolve() };

  const ctx = await setupTest({
    target: {
      wrapDatabase: gate.wrap,
      env: { IMP_IMAGE_EVICT_HIGH_PERCENT: '80', IMP_IMAGE_EVICT_LOW_PERCENT: '60' },
      createStorage: (dataDir) => ({
        ...createXfsBackend({ dataDir, cloneFile: (source, target) => copyFile(source, target) }),
        ...buildStubStoragePressure({ usedBytes: 90, availableBytes: 10 }),
      }),
    },
    hook: async (request, forward) => {
      if (new URL(request.url).pathname === '/move/receive') {
        await beforeStream.run();

        gate.arm();
      }

      return forward();
    },
  });

  beforeStream.run = () =>
    seedImageLastUsed(ctx.target, {
      name: 'web-1111111',
      atMs: Date.parse('2026-08-01T00:00:00Z'),
    });

  await ctx.source.createTestImage('web-1111111');
  await ctx.target.createTestImage('web-1111111');

  writeFileSync(buildImagePaths(ctx.source.dataDir, 'sha256:web-1111111').config, '{}');

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'web-1111111' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const moving = ctx.runMove('dev');

  await gate.reached;

  await ctx.target.images.runImageEviction();

  gate.release();

  const status = await moving;
  const image = await readImageByName(ctx.target.db, 'web-1111111');
  const dev = await readImpByName(ctx.target.db, 'dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(dev?.imageArtifactId).toBe(image?.id);
});

test('it keeps an old image the target has by digest when an eviction reaches the move as it offers the image', async () => {
  const gate = buildQueryGate('sha256:web-1111111');

  onTestFinished(() => {
    gate.release();
  });

  const ctx = await setupTest({
    target: {
      wrapDatabase: gate.wrap,
      env: { IMP_IMAGE_EVICT_HIGH_PERCENT: '80', IMP_IMAGE_EVICT_LOW_PERCENT: '60' },
      createStorage: (dataDir) => ({
        ...createXfsBackend({ dataDir, cloneFile: (source, target) => copyFile(source, target) }),
        ...buildStubStoragePressure({ usedBytes: 90, availableBytes: 10 }),
      }),
    },
  });

  await ctx.source.createTestImage('web-1111111');
  await ctx.target.createTestImage('web-1111111');

  writeFileSync(buildImagePaths(ctx.source.dataDir, 'sha256:web-1111111').config, '{}');

  await seedImageLastUsed(ctx.target, {
    name: 'web-1111111',
    atMs: Date.parse('2026-08-01T00:00:00Z'),
  });

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'web-1111111' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  gate.arm();

  const moving = ctx.runMove('dev');

  await gate.reached;

  await ctx.target.images.runImageEviction();

  gate.release();

  const status = await moving;
  const image = await readImageByName(ctx.target.db, 'web-1111111');
  const dev = await readImpByName(ctx.target.db, 'dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(dev?.imageArtifactId).toBe(image?.id);
});

test('it keeps an old image the target has under the digest of what arrived when an eviction reaches the move as it picks the image', async () => {
  const gate = buildQueryGate('sha256:web-1111111');

  onTestFinished(() => {
    gate.release();
  });

  const ctx = await setupTest({
    target: {
      wrapDatabase: gate.wrap,
      env: { IMP_IMAGE_EVICT_HIGH_PERCENT: '80', IMP_IMAGE_EVICT_LOW_PERCENT: '60' },
      createStorage: (dataDir) => ({
        ...createXfsBackend({ dataDir, cloneFile: (source, target) => copyFile(source, target) }),
        ...buildStubStoragePressure({ usedBytes: 90, availableBytes: 10 }),
      }),
    },
  });

  await ctx.source.createTestImage('web-1111111');

  writeFileSync(buildImagePaths(ctx.source.dataDir, 'sha256:web-1111111').config, '{}');

  await ctx.sourceApp.client.imps.create({ name: 'one', image: 'web-1111111' });
  await ctx.sourceApp.client.imps.stop({ name: 'one' });
  await ctx.runMove('one');
  await ctx.targetApp.client.imps.destroy({ name: 'one' });

  const filed = await readImageByName(ctx.target.db, 'web-1111111');

  invariant(filed);

  await seedImageLastUsed(ctx.target, {
    name: 'web-1111111',
    atMs: Date.parse('2026-08-01T00:00:00Z'),
  });

  await ctx.sourceApp.client.imps.create({ name: 'two', image: 'web-1111111' });
  await ctx.sourceApp.client.imps.stop({ name: 'two' });

  gate.arm(filed.digest);

  const moving = ctx.runMove('two');

  await gate.reached;

  await ctx.target.images.runImageEviction();

  gate.release();

  const status = await moving;
  const image = await readImageByName(ctx.target.db, 'web-1111111');
  const two = await readImpByName(ctx.target.db, 'two');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(two?.imageArtifactId).toBe(image?.id);
});

test('it carries only the grants of secrets the target has', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.source.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });
  await ctx.source.broker.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });
  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');
  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'npm');
  await ctx.target.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_other' });

  const lines = captureImpdLogs();

  const status = await ctx.runMove('dev');
  const grants = await ctx.target.broker.listGrants({ kind: 'name', name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(grants).toStrictEqual(['gh']);
  expect(lines).toContain('WARNING impd.move imp=dev grant npm not kept: secret npm not found');
});

test('it lands an imp without a grant the target cannot write, and logs the grant', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.source.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });
  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');
  await ctx.target.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_other' });

  await runSql(
    ctx.target.db,
    `CREATE TRIGGER refuse_grants BEFORE INSERT ON grants
    BEGIN SELECT RAISE(ABORT, 'grant rows refused'); END`,
  );

  const lines = captureImpdLogs();

  const status = await ctx.runMove('dev');
  const grants = await ctx.target.broker.listGrants({ kind: 'name', name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(grants).toStrictEqual([]);
  expect(lines).toContain('WARNING impd.move imp=dev grant gh not kept: grant rows refused');
});

test('it lands an imp whose egress policy the target does not know with no egress', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(frame.type, {
          ...header,
          imp: { ...header.imp, egress: { mode: 'tunnel', allow: [] } },
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const lines = captureImpdLogs();

  const status = await ctx.runMove('dev');

  expect(status).toMatchObject({ isDone: true, error: null });

  expect(lines).toContain(
    'WARNING impd.move imp=dev unknown egress policy "tunnel"; imported as none',
  );
});

test('it finishes a move whose source parts fail to close, and logs the close', async () => {
  const faults = buildStubStorageFaults();

  const ctx = await setupTest({
    source: {
      createStorage: (dataDir) =>
        faults.wrap(
          createXfsBackend({ dataDir, cloneFile: (source, target) => copyFile(source, target) }),
        ),
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  faults.failOnce('closeMoveSource', new Error('the snapshot is busy'));

  const lines = captureImpdLogs();

  const status = await ctx.runMove('dev');

  expect(status).toMatchObject({ isDone: true, error: null });

  expect(lines).toContain(
    "WARNING impd.move imp=dev closing the source's parts failed: the snapshot is busy",
  );
});

test('it warns at boot that a test range opens moves off the tailnet', async () => {
  const lines = captureImpdLogs();

  await setupTest({ target: { env: { IMP_E2E: '1', IMP_MOVE_TEST_CIDR: '10.70.0.0/24' } } });

  expect(lines).toContain(
    'WARNING impd.move IMP_E2E=1 and IMP_MOVE_TEST_CIDR open moves to 10.70.0.0/24, off the tailnet',
  );
});

test('it carries each grant’s filter to the target', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.source.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });
  await ctx.source.broker.addSecret({ name: 'npm', kind: 'npm', value: 'npm_real' });

  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh', null, {
    filter: { methods: ['GET'], paths: ['/user'] },
  });

  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'npm');
  await ctx.target.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_other' });
  await ctx.target.broker.addSecret({ name: 'npm', kind: 'npm', value: 'npm_other' });

  const status = await ctx.runMove('dev');
  const grants = await ctx.target.broker.listGrantDetails({ kind: 'name', name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });

  expect(grants).toStrictEqual([
    { secret: 'gh', filter: { methods: ['GET'], paths: ['/user'] }, scope: null },
    { secret: 'npm', filter: null, scope: null },
  ]);
});

test('it carries a grant’s scope to a target whose secret has the same binding', async () => {
  const ctx = await setupTest();

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);

  for (const token of ['ghs_one', 'ghs_two', 'ghs_three', 'ghs_four']) {
    app.issue(token, () => Date.now() + 3_600_000);
  }

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const key = buildMockGithubAppKey().privateKeyPem;

  await ctx.source.broker.addSecret({
    name: 'app',
    kind: 'github-app',
    value: key,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  await ctx.target.broker.addSecret({
    name: 'app',
    kind: 'github-app',
    value: key,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'app', null, {
    scope: { kind: 'github-app', repositories: ['widgets'] },
  });

  const status = await ctx.runMove('dev');
  const grants = await ctx.target.broker.listGrantDetails({ kind: 'name', name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });

  expect(grants).toStrictEqual([
    { secret: 'app', filter: null, scope: { kind: 'github-app', repositories: ['widgets'] } },
  ]);
});

test('it carries the repo IDs a grant has seen to the target', async () => {
  const ctx = await setupTest();

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);

  for (const token of ['ghs_one', 'ghs_two', 'ghs_three', 'ghs_four']) {
    app.issue(token, () => Date.now() + 3_600_000);
  }

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const key = buildMockGithubAppKey().privateKeyPem;

  for (const side of [ctx.source, ctx.target]) {
    await side.broker.addSecret({
      name: 'app',
      kind: 'github-app',
      value: key,
      githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
    });
  }

  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'app', null, {
    scope: { kind: 'github-app', repositories: ['widgets'] },
  });

  const dev = await readImpByName(ctx.source.db, 'dev');
  const secret = await readSecret(ctx.source.db, 'app');

  invariant(dev);
  invariant(secret);

  await removeCheckedGrant(ctx.source.db, dev.id, 'app', { authority: null });

  await writeGrant(ctx.source.db, dev.id, secret, {
    filter: undefined,
    scope: { kind: 'github-app', repositories: ['widgets'] },
    repoPins: [{ name: 'widgets', id: 1000 }],
  });

  const status = await ctx.runMove('dev');

  const row = await ctx.target.db
    .selectFrom('grants')
    .select('repo_pins')
    .executeTakeFirstOrThrow();

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(row.repo_pins).toBe('[["widgets",1000]]');
});

test('it leaves a scoped grant behind, and logs it, when the target’s secret is in another installation', async () => {
  const ctx = await setupTest();

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);

  for (const token of ['ghs_one', 'ghs_two', 'ghs_three', 'ghs_four']) {
    app.issue(token, () => Date.now() + 3_600_000);
  }

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const key = buildMockGithubAppKey().privateKeyPem;

  await ctx.source.broker.addSecret({
    name: 'app',
    kind: 'github-app',
    value: key,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  await ctx.target.broker.addSecret({
    name: 'app',
    kind: 'github-app',
    value: key,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '9999' },
  });

  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'app', null, {
    scope: { kind: 'github-app', repositories: ['widgets'] },
  });

  const lines = captureImpdLogs();

  const status = await ctx.runMove('dev');
  const grants = await ctx.target.broker.listGrantDetails({ kind: 'name', name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(grants).toStrictEqual([]);
  expect(lines.join('\n')).toContain('app');
});

test('it leaves a grant without a scope behind, and logs it, when the target’s secret of that name is a github-app secret', async () => {
  const ctx = await setupTest();

  const app = createStubGithubAppEndpoint();

  network.use(app.handler);
  app.issue('ghs_one', () => Date.now() + 3_600_000);

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.source.broker.addSecret({ name: 'deploy', kind: 'github', value: 'ghp_real' });
  await ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'deploy');

  await ctx.target.broker.addSecret({
    name: 'deploy',
    kind: 'github-app',
    value: buildMockGithubAppKey().privateKeyPem,
    githubApp: { clientId: 'Iv1.fakeclient', installationId: '4242' },
  });

  const lines = captureImpdLogs();

  const status = await ctx.runMove('dev');
  const grants = await ctx.target.broker.listGrantDetails({ kind: 'name', name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(grants).toStrictEqual([]);

  expect(lines).toContainEqual(
    expect.stringContaining(
      'WARNING impd.move imp=dev grant deploy not kept: secret deploy is a github-app secret, so its grant needs a scope',
    ),
  );
});

test('it keeps the owed identity reset of a template copy, and its template stays a template', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await seedImageSource(ctx.source, { name: 'ubuntu', source: 'imp', sourceImp: 'golden' });
  await seedImpIdentityResetPending(ctx.source, created.id);

  const status = await ctx.runMove('dev');
  const image = await readImageByName(ctx.target.db, 'ubuntu');
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(image).toMatchObject({ source: 'imp', sourceImp: 'golden' });
  expect(moved?.isIdentityResetPending).toBe(true);
});

test('it keeps an imp created with backup off out of the target’s backups', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu', backup: false });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(moved?.isBackedUp).toBe(false);
});

test('it refuses an imp created with backup off a target that predates the setting, before any byte goes', async () => {
  const ctx = await setupTest({ hook: makeStubOlderMoveTarget('keepsBackupOff') });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu', backup: false });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const landed = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('predates imps left out of backups');
  expect(status.sentBytes).toBe(0);
  expect(landed).toBeUndefined();
});

test('it refuses a public imp a target that predates the policy, before any byte goes', async () => {
  const ctx = await setupTest({ hook: makeStubOlderMoveTarget('keepsPublicEgress') });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'public', allow: [] },
  });

  const status = await ctx.runMove('dev', true);
  const imp = await readImpByName(ctx.source.db, 'dev');
  const landed = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('predates the public egress policy');
  expect(status.sentBytes).toBe(0);
  expect(imp).toMatchObject({ state: 'running', moveState: null });
  expect(landed).toBeUndefined();
});

test('it lands a public imp public on a target that knows the policy', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'public', allow: [] },
  });

  const status = await ctx.runMove('dev', true);
  const policy = await ctx.target.egress.readPolicy({ kind: 'name', name: 'dev' });

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(policy).toStrictEqual({ mode: 'public', allow: [] });
});

test('it keeps the max memory of an elastic imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await seedImpMemory(ctx.source, created.id, { memoryMib: 256, maxMemoryMib: 1024 });

  const status = await ctx.runMove('dev');
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(moved).toMatchObject({ memoryMib: 256, maxMemoryMib: 1024 });
});

test('it refuses to move an elastic imp to a target that would drop its max memory', async () => {
  const ctx = await setupTest({ hook: makeStubOlderMoveTarget('keepsMaxMemory') });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  await seedImpMemory(ctx.source, created.id, { memoryMib: 256, maxMemoryMib: 1024 });

  const status = await ctx.runMove('dev');
  const landed = await readImpByName(ctx.target.db, 'dev');
  const source = await readImpByName(ctx.source.db, 'dev');

  expect(status.error).toContain('predates elastic memory');
  expect(status.sentBytes).toBe(0);
  expect(source).toMatchObject({ state: 'stopped', moveState: null, maxMemoryMib: 1024 });
  expect(landed).toBeUndefined();
});

test('it starts a running elastic imp again that --stop halted when the target refuses its max memory', async () => {
  const ctx = await setupTest({ hook: makeStubOlderMoveTarget('keepsMaxMemory') });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await seedImpMemory(ctx.source, created.id, { memoryMib: 256, maxMemoryMib: 1024 });

  const status = await ctx.runMove('dev', true);
  const source = await readImpByName(ctx.source.db, 'dev');
  const landed = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('predates elastic memory');
  expect(source).toMatchObject({ state: 'running', moveState: null });
  expect(landed).toBeUndefined();
});

test('it logs a halted imp that does not start again when the target refuses its max memory', async () => {
  const ctx = await setupTest({ hook: makeStubOlderMoveTarget('keepsMaxMemory') });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await seedImpMemory(ctx.source, created.id, { memoryMib: 256, maxMemoryMib: 1024 });

  ctx.source.fake.queue('boot', 'fail');

  const lines = captureImpdLogs();

  await ctx.runMove('dev', true);

  expect(lines).toContain(
    String.raw`WARNING impd.move imp=dev could not start it again: boot failed: no agent\nlog tail`,
  );
});

test('it keeps every file the send reads through a GC while the stream goes', async () => {
  const runs: (readonly unknown[])[] = [];

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      if (request.url.endsWith('/move/receive') && request.headers.get(MOVE_PART_HEADER) === '0') {
        const result = await hosts.sourceApp.client.system.gc({});

        runs.push(result.dropped);
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(runs).toStrictEqual([[]]);
});

test('it refuses a grant change to a marked imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.source.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_real' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(ctx.source.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh')).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it refuses an egress policy change to a marked imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(
    ctx.source.egress.setPolicy({ kind: 'name', name: 'dev' }, { mode: 'none', allow: [] }),
  ).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it keeps a prepared send through a restart, and the send after it moves the imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const plan = await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const lines = captureImpdLogs();

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const kept = await readImpByName(ctx.source.db, 'dev');

  const ticket = await ctx.target.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
  });

  await ctx.source.client.moves.send({
    peer: ctx.targetIssuer,
    name: 'dev',
    to: ticket.peerUrl,
    ticket: ticket.ticket,
  });

  const status = await ctx.waitForMove('dev');
  const landed = await readImpByName(ctx.target.db, 'dev');

  expect(kept?.moveState).toBe('sending');

  expect(lines).toContain(
    'INFO impd.move imp=dev a prepared send waits for its send after a restart',
  );

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(landed?.moveState).toBeNull();
});

test('it starts a halted imp again when the target refuses the send that comes after a restart', async () => {
  const ctx = await setupTest({ hook: makeStubOlderMoveTarget('keepsMaxMemory') });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await seedImpMemory(ctx.source, created.id, { memoryMib: 256, maxMemoryMib: 1024 });

  const plan = await ctx.sourceApp.client.moves.prepare({ name: 'dev', stop: true, force: true });

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const ticket = await ctx.target.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
  });

  await ctx.source.client.moves.send({
    peer: ctx.targetIssuer,
    name: 'dev',
    to: ticket.peerUrl,
    ticket: ticket.ticket,
  });

  const status = await ctx.waitForMove('dev');
  const source = await readImpByName(ctx.source.db, 'dev');

  expect(status.error).toContain('predates elastic memory');
  expect(source).toMatchObject({ state: 'running', moveState: null });
});

test('it undoes on restart a send cut short in its stream', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const plan = await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
  });

  await updateMoveSendStep(ctx.source.db, created.id, 'streaming', {
    peer_url: ticket.peerUrl,
    ticket: ticket.ticket,
    peer_issuer: ctx.targetIssuer,
  });

  const lines = captureImpdLogs();

  await ctx.source.restartImpd();
  await ctx.source.moves.waitForRecovery();

  const undone = await readImpByName(ctx.source.db, 'dev');

  expect(undone?.moveState).toBeNull();
  expect(lines).toContain('INFO impd.move imp=dev a send cut short by a restart was undone');
});

test('it logs a recovery after a restart that cannot undo a send cut short', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const plan = await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
  });

  await updateMoveSendStep(ctx.source.db, created.id, 'streaming', {
    peer_url: ticket.peerUrl,
    ticket: ticket.ticket,
    peer_issuer: ctx.targetIssuer,
  });

  await runSql(
    ctx.source.db,
    `CREATE TRIGGER keep_marks BEFORE UPDATE OF move_state ON imps
    BEGIN SELECT RAISE(ABORT, 'move marks kept'); END`,
  );

  const lines = captureImpdLogs();

  await ctx.source.moves.recover();
  await ctx.source.moves.waitForRecovery();

  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(kept?.moveState).toBe('sending');
  expect(lines).toContain('WARNING impd.move recovery after a restart failed: move marks kept');
});

test('it logs a commit on restart that the target refuses, and the source keeps its copy', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.target.imps.destroyImp({ kind: 'name', name: 'dev' }, { isMove: true });

  const lines = captureImpdLogs();

  await ctx.source.moves.recover();
  await ctx.source.moves.waitForRecovery();

  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(kept?.moveState).toBe('moved');

  expect(lines).toContain(
    'WARNING impd.move imp=dev commit after restart: commit: the target answered 409 nothing to commit: the received copy is gone',
  );
});

test('it commits a move whose tailnet name release fails, and logs the release', async () => {
  const tailscale = buildStubTailscale();

  const ctx = await setupTest({
    hook: (request, forward) => {
      if (request.headers.get(MOVE_FINISH_HEADER) === '1') {
        tailscale.failStatus(new Error('tailscaled is down'));
      }

      return forward();
    },
    source: {
      env: { IMP_TAILNET_NAMES: '1', IMP_TAILSCALE_NODE: '1' },
      boundaries: { readTailscale: tailscale.readTailscale },
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const lines = captureImpdLogs();

  const status = await ctx.runMove('dev');

  expect(status).toMatchObject({ isDone: true, error: null });

  expect(lines).toContain(
    'WARNING impd.move imp=dev tailnet name not released yet: tailscaled is down',
  );
});

test('it finishes on restart a send the target has verified', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const failed = await ctx.runMove('dev');

  await ctx.source.moves.recover();

  await waitFor(async () => {
    const imp = await readImpByName(ctx.source.db, 'dev');

    if (imp !== undefined) {
      throw new Error('the source copy is still here');
    }
  });

  const live = await ctx.targetApp.client.imps.get({ name: 'dev' });

  expect(failed.error).toContain('dropped the commit');
  expect(live.move).toBeUndefined();
});

test('it removes on a target restart a stream cut short and tickets never used', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.target);

  const staged = await ctx.target.imps.createImp({
    name: 'half',
    image: 'ubuntu',
    moveTicketId: 'cut-ticket',
  });

  const now = ctx.target.now();

  await writeMoveTicket(
    ctx.target.db,
    buildMockMoveTicketRow({
      id: 'cut-ticket',
      name: 'half',
      imp_id: staged.id,
      issued_at: now,
      stream_by: now + 1000,
      stream_used_at: now,
    }),
  );

  await ctx.targetApp.client.moves.receive({ from: ctx.sourceIssuer, name: 'later', bytes: 1 });

  ctx.target.advance(11 * 60 * 1000);

  await ctx.target.moves.recover();

  const rows = await ctx.target.db.selectFrom('move_tickets').select('id').execute();
  const gone = await readImpByName(ctx.target.db, 'half');

  expect(gone).toBeUndefined();
  expect(rows).toStrictEqual([]);
});

test('it leaves a set ticket and the receiving imp it names alone on a target restart', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.target);

  const staged = await ctx.target.imps.createImp({
    name: 'half',
    image: 'ubuntu',
    moveTicketId: 'set-ticket',
  });

  const now = ctx.target.now();

  await writeMoveTicket(
    ctx.target.db,
    buildMockMoveTicketRow({
      id: 'set-ticket',
      name: 'half',
      kind: 'set',
      set_secret: 'secret',
      imp_id: staged.id,
      issued_at: now,
      stream_by: now - 1000,
      stream_used_at: null,
    }),
  );

  await ctx.target.moves.recover();

  const kept = await readImpById(ctx.target.db, staged.id);
  const rows = await ctx.target.db.selectFrom('move_tickets').select('kind').execute();

  expect(kept).toMatchObject({ name: 'half', moveState: 'receiving' });
  expect(rows).toStrictEqual([{ kind: 'set' }]);
});

test('it removes on a target restart the staged imp of a project, and keeps its namesake', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.target);

  await ctx.target.imps.createImp({ name: 'half', image: 'ubuntu' });

  const staged = await ctx.target.imps.createImp({
    name: 'half',
    image: 'ubuntu',
    project: 'forge',
    moveTicketId: 'cut-ticket',
  });

  const now = ctx.target.now();

  await writeMoveTicket(
    ctx.target.db,
    buildMockMoveTicketRow({
      id: 'cut-ticket',
      name: 'half',
      imp_id: staged.id,
      issued_at: now,
      stream_by: now + 1000,
      stream_used_at: now,
    }),
  );

  await ctx.target.moves.recover();

  const gone = await readImpById(ctx.target.db, staged.id);
  const namesake = await readImpByName(ctx.target.db, 'half');

  expect(gone).toBeUndefined();
  expect(namesake).toMatchObject({ name: 'half', project: null });
});

test('it counts a target that holds the imp unmarked as committed', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  await updateImpMove(ctx.target.db, created.id, null);

  const aborted = await ctx.sourceApp.client.moves.abort({ name: 'dev' });
  const gone = await readImpByName(ctx.source.db, 'dev');

  expect(aborted.isDone).toBe(true);
  expect(gone).toBeUndefined();
});

test('it refuses a resume whose received copy is gone, and the source keeps its copy', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.target.imps.destroyImp({ kind: 'name', name: 'dev' }, { isMove: true });

  expect(
    ctx.sourceApp.client.moves.resume({ peer: ctx.targetIssuer, name: 'dev' }),
  ).rejects.toMatchObject({
    code: 'BAD_GATEWAY',
    message: 'commit: the target answered 409 nothing to commit: the received copy is gone',
  });

  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(kept?.moveState).toBe('moved');
});

test('it refuses a resume past the commit window, and the source keeps its copy', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  ctx.target.advance(24 * 60 * 60 * 1000 + 60_000);

  expect(
    ctx.sourceApp.client.moves.resume({ peer: ctx.targetIssuer, name: 'dev' }),
  ).rejects.toMatchObject({
    code: 'BAD_GATEWAY',
    message: 'commit: the target answered 410 the commit window ended; reissue the ticket',
  });

  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(kept?.moveState).toBe('moved');
});

test('it fails a send whose target answers the commit as not committed', async () => {
  const ctx = await setupTest({
    hook: (request, forward, hosts) =>
      request.url.endsWith('/move/commit')
        ? hosts.signAnswer(Response.json({ isCommitted: false }))
        : forward(),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const source = await readImpByName(ctx.source.db, 'dev');

  expect(status.error).toContain('commit: the target did not commit');
  expect(source?.moveState).toBe('moved');
});

test('it moves the imp to the target when its commit lands before a racing abort', async () => {
  const dropped = makeStubDroppedCommit();
  const committed = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      if (request.url.endsWith('/move/abort')) {
        await committed.promise;
      }

      const response = await dropped(request, forward, hosts);

      if (request.url.endsWith('/move/commit')) {
        committed.resolve(undefined);
      }

      return response;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  const settled = await Promise.allSettled([
    ctx.sourceApp.client.moves.abort({ name: 'dev' }),
    ctx.sourceApp.client.moves.resume({ peer: ctx.targetIssuer, name: 'dev' }),
  ]);

  const source = await readImpByName(ctx.source.db, 'dev');
  const target = await readImpByName(ctx.target.db, 'dev');

  expect(settled.map((result) => result.status)).toStrictEqual(['fulfilled', 'fulfilled']);
  expect(source).toBeUndefined();
  expect(target?.moveState).toBeNull();
});

test('it keeps the imp on the source when a racing abort reaches the target before the commit', async () => {
  const dropped = makeStubDroppedCommit();
  const aborted = Promise.withResolvers<undefined>();
  const commits = { sent: 0 };

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      if (request.url.endsWith('/move/commit')) {
        commits.sent += 1;
      }

      if (request.url.endsWith('/move/commit') && commits.sent > 1) {
        await aborted.promise;
      }

      const response = await dropped(request, forward, hosts);

      if (request.url.endsWith('/move/abort')) {
        aborted.resolve(undefined);
      }

      return response;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  const settled = await Promise.allSettled([
    ctx.sourceApp.client.moves.resume({ peer: ctx.targetIssuer, name: 'dev' }),
    ctx.sourceApp.client.moves.abort({ name: 'dev' }),
  ]);

  const source = await readImpByName(ctx.source.db, 'dev');
  const target = await readImpByName(ctx.target.db, 'dev');

  expect(settled.map((result) => result.status)).toStrictEqual(['rejected', 'fulfilled']);
  expect(source?.moveState).toBeNull();
  expect(target).toBeUndefined();
});

test('it takes a receive with a token that manages the whole host', async () => {
  const ctx = await setupTest();
  const made = await ctx.targetApp.client.tokens.create({ name: 'mover', scope: 'manage' });

  const client = ctx.target.buildClient(made.secret);

  const ticket = await client.moves.receive({ from: ctx.sourceIssuer, name: 'dev', bytes: 1 });

  expect(ticket.peerUrl).toBe(TARGET_URL);
});

test('it refuses a receive with a token scoped to imps', async () => {
  const ctx = await setupTest();

  const made = await ctx.targetApp.client.tokens.create({
    name: 'mover',
    scope: 'manage',
    imps: ['dev'],
  });

  const client = ctx.target.buildClient(made.secret);

  expect(
    client.moves.receive({ from: ctx.sourceIssuer, name: 'dev', bytes: 1 }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

test('it refuses a reissue with a token scoped to imps', async () => {
  const ctx = await setupTest();

  const made = await ctx.targetApp.client.tokens.create({
    name: 'mover',
    scope: 'manage',
    imps: ['dev'],
  });

  const client = ctx.target.buildClient(made.secret);

  expect(client.moves.reissue({ from: ctx.sourceIssuer, name: 'dev' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
});

test('it refuses an exec in a marked imp', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  expect(ctx.source.imps.openExec('dev', { argv: ['true'], tty: false })).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('it writes each /move step of the target to its audit log as the host that signed it', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  const calls = await ctx.targetApp.client.audit.calls({});

  const steps = calls.filter((call) => call.procedure.startsWith('move.'));

  expect(steps.map((call) => call.procedure)).toContain('move.commit');
  expect(steps).toIncludeAllPartialMembers([{ imp: 'dev', actor: 'host', actorName: 'source' }]);
  expect(steps.filter((call) => call.imp !== 'dev' || call.actor !== 'host')).toStrictEqual([]);
});

test('it goes on with a stream longer than 10 minutes while its parts keep coming', async () => {
  const ctx = await setupTest({
    partBytes: 4096,
    hook: (request, forward, hosts) => {
      if (request.headers.has(MOVE_PART_HEADER)) {
        hosts.target.advance(50_000);
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, 'x'.repeat(64 * 1024));

  const status = await ctx.runMove('dev');

  expect(status).toMatchObject({ isDone: true, error: null });
});

test('it ends the stream when a part comes more than 60 s after the last', async () => {
  const ctx = await setupTest({
    partBytes: 4096,
    hook: (request, forward, hosts) => {
      if (request.headers.get(MOVE_PART_HEADER) === '1') {
        hosts.target.advance(61_000);
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, 'x'.repeat(64 * 1024));

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('the next part of the move stream came too late');
  expect(staged).toBeUndefined();
});

test('it refuses a stream that does not start with its header', async () => {
  const ctx = await setupTest({ hook: makeStubMoveStreamRewrite((frames) => frames.slice(1)) });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('the stream does not start with its header');
  expect(staged).toBeUndefined();
});

test('it logs on the target a stream that fails, once and with its imp', async () => {
  const ctx = await setupTest({ hook: makeStubMoveStreamRewrite((frames) => frames.slice(1)) });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const lines = captureImpdLogs();

  await ctx.runMove('dev');

  expect(
    lines.filter((line) => line.includes('the stream does not start with its header')),
  ).toStrictEqual([
    'WARNING impd.move imp=dev the move stream failed: the stream does not start with its header',
    'WARNING impd.move imp=dev receive: the target answered 400 the stream does not start with its header',
  ]);
});

test("it takes a stream whose header names its ticket's imp", async () => {
  const ctx = await setupTest({ hook: makeStubMoveStreamRewrite((frames) => frames) });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.error).toBeNull();
});

test.each([
  ['a different name', 'other', '403 the ticket is for dev, not other'],
  [
    'a case variant',
    'Dev',
    "400 the stream's header is not valid: imp.name must be a lowercase letter",
  ],
  [
    'an empty name',
    '',
    "400 the stream's header is not valid: imp.name must be a lowercase letter",
  ],
  [
    'a name with whitespace',
    'dev ',
    "400 the stream's header is not valid: imp.name must be a lowercase letter",
  ],
  [
    'a unicode look-alike',
    'd\u0435v',
    "400 the stream's header is not valid: imp.name must be a lowercase letter",
  ],
])(
  "it refuses a stream whose header names %s for its ticket's imp",
  async (_kind, name, refusal) => {
    const ctx = await setupTest({
      hook: makeStubMoveStreamRewrite((frames) =>
        frames.map((frame) => {
          if (frame.type !== MOVE_FRAMES.header) {
            return frame;
          }

          const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

          return buildJsonMoveFrame(frame.type, { ...header, imp: { ...header.imp, name } });
        }),
      ),
    });

    await createUbuntuImage(ctx.source);
    await createUbuntuImage(ctx.target);

    await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
    await ctx.sourceApp.client.imps.stop({ name: 'dev' });

    const status = await ctx.runMove('dev');
    const staged = await listImps(ctx.target.db);

    expect(status.error).toStartWith(`receive: the target answered ${refusal}`);
    expect(staged).toStrictEqual([]);
  },
);

test('it refuses a stream for an imp id the target has', async () => {
  const taken = { id: '' };

  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(frame.type, { ...header, imp: { ...header.imp, id: taken.id } });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const other = await ctx.targetApp.client.imps.create({ name: 'other', image: 'ubuntu' });

  taken.id = other.id;

  const status = await ctx.runMove('dev');

  expect(status.error).toContain(`this host has an imp with id ${other.id}`);
});

test('it refuses a stream that leaves out an image the target lacks', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(frame.type, {
          ...header,
          image: { ...header.image, isIncluded: false },
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('this host has no image sha256:ubuntu');
});

test('it refuses a stream that ends after its header', async () => {
  const ctx = await setupTest({ hook: makeStubMoveStreamRewrite((frames) => frames.slice(0, 1)) });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('the stream has no checkpoint file');
});

test('it refuses a stream that sends one file where another goes', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) =>
        frame.type === MOVE_FRAMES.file
          ? buildJsonMoveFrame(frame.type, {
              ...MoveFileSchema.parse(readJsonPayload(frame.payload)),
              kind: 'disk',
            })
          : frame,
      ),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('the stream sent disk where checkpoint goes');
});

test('it refuses a stream that ends inside a file', async () => {
  const ctx = await setupTest({ hook: makeStubMoveStreamRewrite((frames) => frames.slice(0, 2)) });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('the stream ended inside a file');
});

test('it refuses a file whose sha256 does not match its data', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) =>
        frame.type === MOVE_FRAMES.fileEnd
          ? buildJsonMoveFrame(frame.type, {
              ...FileEndSchema.parse(readJsonPayload(frame.payload)),
              sha256: '0'.repeat(64),
            })
          : frame,
      ),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('checkpoint: the sha256 does not match the data');
});

test('it refuses a frame inside a file that is neither data nor its end', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) => [
      ...frames.slice(0, 2),
      buildJsonMoveFrame(MOVE_FRAMES.end, {}),
    ]),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain(`an unexpected frame ${String(MOVE_FRAMES.end)} in a file`);
});

test('it refuses a data frame past the end of its file', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) =>
        frame.type === MOVE_FRAMES.file
          ? buildJsonMoveFrame(frame.type, {
              ...MoveFileSchema.parse(readJsonPayload(frame.payload)),
              sizeBytes: 0,
            })
          : frame,
      ),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('a DATA frame past the end of its file');
});

test('it refuses a stream that does not end with END', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.filter((frame) => frame.type !== MOVE_FRAMES.end),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('the stream does not end with END');
  expect(staged).toBeUndefined();
});

test('it refuses ZFS streams that do not name each checkpoint once', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(frame.type, { ...header, streams: [] });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('the streams do not name each checkpoint once');
});

test('it refuses ZFS streams on a target that is not on ZFS', async () => {
  const ctx = await setupTest({
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(frame.type, {
          ...header,
          streams: [
            { checkpoint: 0, dataset: 0, base: null },
            { checkpoint: null, dataset: 0, base: 0 },
          ],
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('this host is not on ZFS: it takes a move as files only');
});

test('it moves the memory of a sleeping imp between two ZFS hosts with its parts and its meta, and wakes it there', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    isShared: true,
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const sent = await readSleepFiles(ctx.source, created.id);
  const sentMeta = await readSleepMeta(ctx.source.db, created.id);

  invariant(sent);

  const sentBytes = {
    vmstate: readFileSync(sent.vmstate, 'utf8'),
    mem: readFileSync(sent.memFile, 'utf8'),
  };

  const status = await ctx.runMove('dev');
  const received = await readSleepFiles(ctx.target, created.id);
  const receivedMeta = await readSleepMeta(ctx.target.db, created.id);

  invariant(received);

  const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

  expect(status.error).toBeNull();

  expect({
    vmstate: readFileSync(received.vmstate, 'utf8'),
    mem: readFileSync(received.memFile, 'utf8'),
  }).toStrictEqual(sentBytes);

  expect(receivedMeta).toStrictEqual(sentMeta);
  expect(woken.state).toBe('running');
  expect(ctx.target.fake.wakes).toHaveLength(1);
});

test('it sends the disk and its checkpoints between two ZFS hosts as ZFS streams', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev', true);
  const checkpoints = await ctx.targetApp.client.checkpoints.list({ name: 'dev' });
  const left = await readImpByName(ctx.source.db, 'dev');

  const received = targetZfs
    .readPool()
    .commands.filter((command) => command.startsWith('zfs recv'));

  invariant(checkpoints[0]);

  expect(status.error).toBeNull();
  expect(checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['one']);
  expect(received).toHaveLength(2);

  expect(targetZfs.readPool().listSnapshots()).toContainEqual(
    expect.stringMatching(new RegExp(`@${checkpoints[0].id}$`, 'u')),
  );

  expect(left).toBeUndefined();
});

test.each([
  ['source', false, 'sourceApp'],
  ['source', true, 'sourceApp'],
  ['target', false, 'targetApp'],
  ['target', true, 'targetApp'],
] as const)(
  'it finds nothing for a GC on the %s to drop or keep after a ZFS move (orphans: %p)',
  async (_host, orphans, app) => {
    const sourceZfs = buildStubZfsStorage('tank/imp');
    const targetZfs = buildStubZfsStorage('tank/imp');

    const ctx = await setupTest({
      source: { createStorage: sourceZfs.createStorage },
      target: { createStorage: targetZfs.createStorage },
    });

    await createZfsUbuntuImage(ctx.source);
    await createZfsUbuntuImage(ctx.target);

    await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
    await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });
    await ctx.runMove('dev', true);

    const sweep = await ctx[app].client.system.gc({ orphans });

    expect(sweep.dropped).toStrictEqual([]);
    expect(sweep.kept).toStrictEqual([]);
  },
);

test('it leaves no move snapshot and no staging dataset in either pool after a ZFS move', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev', true);

  const snapshots = [sourceZfs, targetZfs].flatMap((zfs) => zfs.readPool().listSnapshots());
  const datasets = [sourceZfs, targetZfs].flatMap((zfs) => zfs.readPool().listDatasets());

  expect(status.error).toBeNull();
  expect(snapshots).not.toContainEqual(expect.stringContaining('@mv-'));
  expect(datasets).not.toContainEqual(expect.stringContaining('/staging/'));
});

test('it never commits a ZFS stream whose sum does not match', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) =>
        frame.type === MOVE_FRAMES.fileEnd
          ? buildJsonMoveFrame(frame.type, {
              ...FileEndSchema.parse(readJsonPayload(frame.payload)),
              sha256: '0'.repeat(64),
            })
          : frame,
      ),
    ),
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev', true);

  const pool = targetZfs.readPool();
  const received = pool.commands.filter((command) => command.startsWith('zfs recv'));

  const cleaned = pool.commands.filter(
    (command) => command.includes('/staging/mvin-') && !command.startsWith('zfs recv'),
  );

  const absent = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('ZFS stream 0: the sha256 does not match');
  expect(received).toHaveLength(1);
  expect(pool.listDatasets()).not.toContainEqual(expect.stringContaining('/staging/'));
  expect(cleaned).toStrictEqual([]);
  expect(absent).toBeUndefined();
});

test('it moves an imp between ZFS hosts again after a stream whose sum did not match', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');
  const corrupt = { remaining: 1 };

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.fileEnd || corrupt.remaining === 0) {
          return frame;
        }

        corrupt.remaining -= 1;

        return buildJsonMoveFrame(frame.type, { sha256: '0'.repeat(64) });
      }),
    ),
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const failed = await ctx.runMove('dev', true);

  await ctx.sourceApp.client.moves.abort({ name: 'dev' });

  const retried = await ctx.runMove('dev', true);

  expect(failed.error).toContain('ZFS stream 0: the sha256 does not match');
  expect(retried).toMatchObject({ isDone: true, error: null });
});

test('it refuses a ZFS move whose stream leaves out a ZFS stream', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.filter((frame) => frame.type !== MOVE_FRAMES.file),
    ),
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  const status = await ctx.runMove('dev', true);

  expect(status.error).toContain('the stream has no ZFS stream 0');
});

test('it refuses a ZFS stream that ends before its sum', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) =>
        frame.type === MOVE_FRAMES.fileEnd ? buildJsonMoveFrame(MOVE_FRAMES.end, {}) : frame,
      ),
    ),
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  const status = await ctx.runMove('dev', true);

  expect(status.error).toContain('ZFS stream 0 ended early');
});

test('it refuses a ZFS stream whose data frames come out of order', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.data) {
          return frame;
        }

        const payload = new Uint8Array(frame.payload);

        new DataView(payload.buffer).setBigUint64(0, 1n);

        return { type: frame.type, payload };
      }),
    ),
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  const status = await ctx.runMove('dev', true);

  expect(status.error).toContain('ZFS stream 0: a DATA frame out of order');
});

test('it fails a ZFS move to a target that left ZFS since the prepare', async () => {
  const sourceZfs = buildStubZfsStorage('tank/imp');
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({
    source: { createStorage: sourceZfs.createStorage },
    target: { createStorage: targetZfs.createStorage },
    hook: makeStubSwitchedStorageTarget('xfs'),
  });

  await createZfsUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  const status = await ctx.runMove('dev', true);

  expect(status.error).toContain('the target is not on ZFS any more; prepare the move again');
});

test('it moves an imp from an XFS host to a ZFS host as files, its checkpoints as snapshots', async () => {
  const targetZfs = buildStubZfsStorage('tank/imp');

  const ctx = await setupTest({ target: { createStorage: targetZfs.createStorage } });

  await createUbuntuImage(ctx.source);
  await createZfsUbuntuImage(ctx.target);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, 'hello');

  await ctx.sourceApp.client.checkpoints.create({ name: 'dev', label: 'one' });

  const status = await ctx.runMove('dev');
  const checkpoints = await ctx.targetApp.client.checkpoints.list({ name: 'dev' });

  invariant(checkpoints[0]);

  expect(status.error).toBeNull();

  expect(readFileSync(ctx.target.storage.resolveImpPaths(created.id).disk, 'utf8')).toStartWith(
    'hello',
  );

  expect(targetZfs.readPool().listDatasets()).toContain(`tank/imp/artifacts/${checkpoints[0].id}`);
});

test('it writes each move mark MOVE_TRANSITIONS holds, and no other, on both hosts', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  const written: (readonly [MoveState | null, MoveState | null])[] = [];

  const collectMarks = (events: readonly LoggedImpEvent[]): void => {
    const marks = new Map<string, MoveState | null>();

    for (const event of events) {
      if (event.ev === 'ImpAdded' || event.ev === 'ImpChanged') {
        const from = marks.get(event.imp.id) ?? null;

        if (from !== event.imp.moveState) {
          written.push([from, event.imp.moveState]);
        }

        marks.set(event.imp.id, event.imp.moveState);
      }
    }
  };

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });
  await ctx.sourceApp.client.moves.abort({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.sourceApp.client.moves.abort({ name: 'dev' });
  await ctx.sourceApp.client.imps.create({ name: 'web', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'web' });
  await ctx.runMove('web');

  const sourceEvents = await readLoggedEvents(ctx.source.db, 0);
  const targetEvents = await readLoggedEvents(ctx.target.db, 0);

  collectMarks(sourceEvents);
  collectMarks(targetEvents);

  expect(new Set(written.map(([from, to]) => `${String(from)} → ${String(to)}`))).toStrictEqual(
    new Set(MOVE_TRANSITIONS.map(([from, to]) => `${String(from)} → ${String(to)}`)),
  );
});

test('it refuses a commit for a name that became the API host after the stream landed', async () => {
  const ctx = await setupTest({
    hook: (request, forward, hosts) => {
      if (request.url.endsWith('/move/commit')) {
        Object.assign(hosts.target.config, {
          https: {
            domain: 'imp.example.com',
            apiHost: 'dev.imp.example.com',
            httpsPort: 443,
            public: null,
          },
        });
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const target = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toContain('imp name dev is taken');
  expect(target?.moveState).not.toBeNull();
  expect(ctx.commits).toStrictEqual([]);
});

test('it leaves a ticket unused when its name became the API host before the stream', async () => {
  const refused: boolean[] = [];

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      if (request.headers.get(MOVE_PART_HEADER) !== '0') {
        return forward();
      }

      Object.assign(hosts.target.config, {
        https: {
          domain: 'imp.example.com',
          apiHost: 'dev.imp.example.com',
          httpsPort: 443,
          public: null,
        },
      });

      const response = await forward();

      // the receiver claims the ticket for the stream, then gives the claim back on a refusal
      await waitFor(async () => {
        const tickets = await listMoveTickets(hosts.target.db);

        expect(tickets.map((ticket) => ticket.stream_used_at)).toStrictEqual([null]);
      });

      refused.push(true);

      return response;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('imp name dev is taken');
  expect(refused).toStrictEqual([true]);
});

test('it leaves a ticket unused when its stream names another imp', async () => {
  const refused: boolean[] = [];

  const rewrite = makeStubMoveStreamRewrite((frames) =>
    frames.map((frame) => {
      if (frame.type !== MOVE_FRAMES.header) {
        return frame;
      }

      const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

      return buildJsonMoveFrame(frame.type, { ...header, imp: { ...header.imp, name: 'other' } });
    }),
  );

  const ctx = await setupTest({
    hook: async (request, forward, hosts) => {
      const response = await rewrite(request, forward);

      if (request.headers.get(MOVE_PART_HEADER) === '0') {
        await waitFor(async () => {
          const tickets = await listMoveTickets(hosts.target.db);

          expect(tickets.map((ticket) => ticket.stream_used_at)).toStrictEqual([null]);
        });

        refused.push(true);
      }

      return response;
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status.error).toContain('the ticket is for dev, not other');
  expect(refused).toStrictEqual([true]);
});

test('it moves an imp in a project whose bare name is the API host', async () => {
  const ctx = await setupTest({
    hook: (_request, forward, hosts) => {
      Object.assign(hosts.target.config, {
        https: {
          domain: 'imp.example.com',
          apiHost: 'forge.imp.example.com',
          httpsPort: 443,
          public: null,
        },
      });

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.source.imps.createImp({
    name: 'forge',
    image: await ctx.source.images.resolveImage('ubuntu'),
    project: 'yard',
  });

  await ctx.sourceApp.client.imps.stop({ name: 'yard/forge' });

  const status = await ctx.runMove('yard/forge');
  const held = await listImps(ctx.target.db);

  expect(status.error).toBeNull();
  expect(held.map((imp) => formatImpRef(imp))).toStrictEqual(['yard/forge']);
});

test('#abort refuses a caller whose guard fails, and leaves the imp marked', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const aborting = ctx.source.impd.moves.abort({ kind: 'name', name: 'dev' }, () =>
    Promise.reject(buildCredentialGoneError()),
  );

  expect(aborting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([aborting]);

  const listed = await ctx.sourceApp.client.imps.get({ name: 'dev' });

  expect(listed.move).toBe('sending');
});

test('#send refuses a caller whose guard fails, and starts no send', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });

  const plan = await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
  });

  const sending = ctx.source.impd.moves.send(
    { kind: 'name', name: 'dev' },
    ticket.peerUrl,
    ticket.ticket,
    { peer: ctx.targetIssuer, guard: () => Promise.reject(buildCredentialGoneError()) },
  );

  expect(sending).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([sending]);

  const status = await ctx.sourceApp.client.moves.status({ name: 'dev' });

  expect([status.sentBytes, ctx.commits]).toStrictEqual([0, []]);
});

test('#resume refuses a caller whose guard fails, and leaves the commit undone', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  const resuming = ctx.source.impd.moves.resume(
    { kind: 'name', name: 'dev' },
    undefined,
    ctx.targetIssuer,
    () => Promise.reject(buildCredentialGoneError()),
  );

  expect(resuming).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([resuming]);

  const source = await readImpByName(ctx.source.db, 'dev');
  const target = await readImpByName(ctx.target.db, 'dev');

  expect([source?.moveState, target?.moveState]).toStrictEqual(['moved', 'receiving']);
});

test('#issueTicket refuses a caller whose guard fails, and writes no ticket', async () => {
  const ctx = await setupTest();

  const issuing = ctx.target.impd.moves.issueTicket('dev', null, 1, {
    from: ctx.sourceIssuer,
    guard: () => Promise.reject(buildCredentialGoneError()),
  });

  expect(issuing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([issuing]);

  const tickets = await ctx.target.db.selectFrom('move_tickets').select('id').execute();

  expect(tickets).toStrictEqual([]);
});

test('#reissueTicket refuses a caller whose guard fails, and writes no ticket', async () => {
  const ctx = await setupTest({ hook: makeStubDroppedCommit() });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.runMove('dev');

  const before = await ctx.target.db.selectFrom('move_tickets').select('id').execute();

  const reissuing = ctx.target.impd.moves.reissueTicket('dev', ctx.sourceIssuer, () =>
    Promise.reject(buildCredentialGoneError()),
  );

  expect(reissuing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([reissuing]);

  const after = await ctx.target.db.selectFrom('move_tickets').select('id').execute();

  expect(after).toStrictEqual(before);
});

test('#abort runs its guard once, and a refusal leaves the imp marked', async () => {
  const ctx = await setupTest();

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.stop({ name: 'dev' });
  await ctx.sourceApp.client.moves.prepare({ name: 'dev' });

  const checks = { count: 0 };

  const aborting = ctx.source.impd.moves.abort({ kind: 'name', name: 'dev' }, () => {
    checks.count += 1;

    return Promise.reject(buildCredentialGoneError());
  });

  expect(aborting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([aborting]);

  const listed = await ctx.sourceApp.client.imps.get({ name: 'dev' });

  expect([checks.count, listed.move]).toStrictEqual([1, 'sending']);
});

test('#issueTicket refuses a caller whose token row is gone, and writes no ticket', async () => {
  const ctx = await setupTest();

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const issuing = ctx.target.impd.moves.issueTicket('dev', null, 1, {
    from: ctx.sourceIssuer,
    guard: (queries = ctx.target.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  expect(issuing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([issuing]);

  const tickets = await listMoveTickets(ctx.target.db);

  expect(tickets).toStrictEqual([]);
});

test('#issueTicket reads the caller first in the transaction that writes the ticket', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.target.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.target.db);

  await ctx.target.impd.moves.issueTicket('dev', null, 1, {
    from: ctx.sourceIssuer,
    guard: (queries = ctx.target.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  expect(log.readWriteTransaction('move_tickets').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});
