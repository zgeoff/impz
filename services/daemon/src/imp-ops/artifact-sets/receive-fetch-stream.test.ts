import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { buildMockSendBegin } from '../../test-utils/vm/build-mock-send-begin';
import { buildStubZfsStorage } from '../../test-utils/vm/build-stub-zfs-storage';
import { receiveFetchStream } from './receive-fetch-stream';

async function setupTest() {
  const dataDir = mkdtempSync('/var/tmp/receive-fetch-stream-');

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const zfs = buildStubZfsStorage('tank/imp');
  const storage = zfs.createStorage(dataDir);

  await storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  // a fetch of one stream, whose descriptor is the stream's own unless the test says otherwise
  const receive = (
    stream: Uint8Array,
    descriptor: Partial<{
      digest: string;
      size: number;
      diskBytes: number;
      quotaBytes: number;
    }> = {},
  ) => {
    const digest = new Bun.CryptoHasher('sha256').update(stream).digest('hex');

    return receiveFetchStream(
      storage.streams,
      {
        operationId: 'op-1',
        artifactId: 'md-1',
        layer: {
          mediaType: 'application/vnd.impz.part.zfs-stream.v1',
          digest: descriptor.digest ?? `sha256:${digest}`,
          size: descriptor.size ?? stream.byteLength,
        },
        bounds: {
          quotaBytes: descriptor.quotaBytes ?? 64 * 1024 * 1024,
          diskBytes: descriptor.diskBytes ?? 4,
        },
      },
      {
        signal: new AbortController().signal,
        repository: { openBlob: () => Promise.resolve(new Blob([stream]).stream()) },
      },
    );
  };

  return {
    storage,
    receive,
    commit: () => storage.streams?.commit('fetch-op-1-', 'md-1'),
    listStaged: () =>
      zfs
        .readPool()
        .listDatasets()
        .filter((name) => name.includes('fetch-op-1-')),
    listReceives: () => zfs.readPool().commands.filter((command) => command.startsWith('zfs recv')),
    readQuota: () => zfs.readPool().readProperty('tank/imp/artifacts/fetch-op-1-', 'quota'),
  };
}

test('it receives a stream into the staging dataset under its quota, and the commit makes it the artifact', async () => {
  const ctx = await setupTest();

  const document = JSON.stringify({
    guid: 'g1',
    baseGuid: null,
    files: { 'rootfs.ext4': 'ZGlzaw==' },
  });

  await ctx.receive(Buffer.concat([buildMockSendBegin(), Buffer.from(document)]));

  const staged = { datasets: ctx.listStaged(), quota: ctx.readQuota() };

  await ctx.commit();

  const path = await ctx.storage.openPart('md-1', 'disk');

  expect({ staged, disk: readFileSync(path, 'utf8') }).toStrictEqual({
    staged: {
      datasets: ['tank/imp/artifacts/fetch-op-1-', 'tank/imp/artifacts/fetch-op-1-/md-1'],
      quota: String(64 * 1024 * 1024),
    },
    disk: 'disk',
  });
});

test.each([
  [
    'whose digest does not match',
    { digest: `sha256:${'0'.repeat(64)}` },
    /does not match its digest/v,
  ],
  ['that ends short of its length', { size: 4096 }, /ended at \d+ of its 4096 bytes/v],
  ['that runs past its length', { size: 350 }, /runs past its length of 350 bytes/v],
  ['whose disk has another length', { diskBytes: 8 }, /4 bytes long, where the move's disk is 8/v],
] as const)(
  'it refuses a stream %s, and leaves no dataset',
  async (_label, descriptor, refusal) => {
    const ctx = await setupTest();

    const document = JSON.stringify({
      guid: 'g1',
      baseGuid: null,
      files: { 'rootfs.ext4': 'ZGlzaw==' },
    });

    const received = ctx.receive(
      Buffer.concat([buildMockSendBegin(), Buffer.from(document)]),
      descriptor,
    );

    await expect(received).rejects.toThrow(refusal);

    await received.catch(() => {});

    expect(ctx.listStaged()).toStrictEqual([]);
  },
);

test('it refuses a stream that declares more bytes than its ticket allows before zfs recv reads a byte', async () => {
  const ctx = await setupTest();

  const document = JSON.stringify({
    guid: 'g1',
    baseGuid: null,
    files: { 'rootfs.ext4': 'ZGlzaw==' },
  });

  const received = ctx.receive(Buffer.concat([buildMockSendBegin(), Buffer.from(document)]), {
    quotaBytes: 64,
  });

  await expect(received).rejects.toThrow(/over the 64 bytes its ticket allows/v);

  await received.catch(() => {});

  expect(ctx.listReceives()).toStrictEqual([]);
});

test('it refuses a compound stream before zfs recv reads a byte', async () => {
  const ctx = await setupTest();

  const document = JSON.stringify({ guid: 'g1', baseGuid: null });

  const received = ctx.receive(
    Buffer.concat([buildMockSendBegin({ versionInfo: 2n }), Buffer.from(document)]),
  );

  await expect(received).rejects.toThrow(/compound/v);

  await received.catch(() => {});

  expect(ctx.listReceives()).toStrictEqual([]);
});

test('it refuses a received disk that holds more than its rootfs.ext4, and leaves no dataset', async () => {
  const ctx = await setupTest();

  const document = JSON.stringify({
    guid: 'g1',
    baseGuid: null,
    files: { 'rootfs.ext4': 'ZGlzaw==', 'payload.sh': 'IyEvYmluL3No' },
  });

  const received = ctx.receive(Buffer.concat([buildMockSendBegin(), Buffer.from(document)]));

  await expect(received).rejects.toThrow(/the received disk holds \[.*payload\.sh/v);

  await received.catch(() => {});

  expect(ctx.listStaged()).toStrictEqual([]);
});

test('it receives a stream again from nothing after a receive that failed', async () => {
  const ctx = await setupTest();

  const failed = JSON.stringify({
    guid: 'g1',
    baseGuid: null,
    files: { 'rootfs.ext4': 'ZGlzaw==' },
  });

  const retried = JSON.stringify({
    guid: 'g2',
    baseGuid: null,
    files: { 'rootfs.ext4': 'ZGlzaw==' },
  });

  await ctx
    .receive(Buffer.concat([buildMockSendBegin(), Buffer.from(failed)]), { diskBytes: 8 })
    .catch(() => {});

  await ctx.receive(Buffer.concat([buildMockSendBegin(), Buffer.from(retried)]));

  expect(ctx.listStaged()).toStrictEqual([
    'tank/imp/artifacts/fetch-op-1-',
    'tank/imp/artifacts/fetch-op-1-/md-1',
  ]);
});
