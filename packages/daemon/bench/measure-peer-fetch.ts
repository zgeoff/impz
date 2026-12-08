// Times one fetch of a set of random bytes over the peer routes. Run it as
// `BENCH_DATA_DIR=<real disk> BENCH_BYTES=<n> bun test ./packages/daemon/bench/measure-peer-fetch.ts
// --timeout 3600000`: the hosts come from test utils, and bun test drops flags it does not know.
import { expect, test } from 'bun:test';
import { randomFillSync } from 'node:crypto';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { createSetPeer } from '../src/test-utils/imp-ops/create-set-peer';

const CHUNK_BYTES = 16 * 1024 * 1024;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

async function readFilesystemType(path: string): Promise<string> {
  const child = Bun.spawn(['stat', '-f', '-c', '%T', path], { stdout: 'pipe' });

  const text = await new Response(child.stdout).text();

  await child.exited;

  return text.trim();
}

function writeRandomFile(path: string, sizeBytes: number): void {
  const descriptor = openSync(path, 'w');
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);

  for (let written = 0; written < sizeBytes; written += CHUNK_BYTES) {
    randomFillSync(chunk);
    writeSync(descriptor, chunk, 0, Math.min(CHUNK_BYTES, sizeBytes - written));
  }

  closeSync(descriptor);
}

test('it fetches a set of random bytes over the peer routes', async () => {
  const dataDir = process.env['BENCH_DATA_DIR'];
  const sizeBytes = Number(process.env['BENCH_BYTES'] ?? 2 * GIB);

  if (dataDir === undefined) {
    throw new Error('set BENCH_DATA_DIR to a folder on a real disk');
  }

  mkdirSync(dataDir, { recursive: true });

  const filesystem = await readFilesystemType(dataDir);

  if (filesystem === 'tmpfs' || filesystem === 'ramfs') {
    throw new Error(`BENCH_DATA_DIR is on ${filesystem}, which holds the bytes in RAM`);
  }

  const peer = await createSetPeer({ parentDir: dataDir });

  await peer.source.seed.impDisk('imp-a', '');

  writeRandomFile(peer.source.storage.resolveImpPaths('imp-a').disk, sizeBytes);

  const created = await peer.source.artifacts.createArtifact({
    kind: 'move-disk',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'set:move/t1',
  });

  const disk = peer.source.requireCreated(created);

  await peer.openSend(peer.ticket);

  await peer.source.sets.publishSet({
    name: 'move/t1',
    repository: 'peer',
    artifactIds: [disk.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  let peakRssBytes = process.memoryUsage().rss;
  const baselineRssBytes = peakRssBytes;

  const sampler = setInterval(() => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
  }, 100);

  const startedAtMs = performance.now();

  await peer.target.sets.fetchSet({
    name: 'move/t1',
    repository: { kind: 'peer', ...peer.readTarget(peer.ticket) },
    holder: 'set:move/t1',
    tags: 'drop',
  });

  const seconds = (performance.now() - startedAtMs) / 1000;

  clearInterval(sampler);

  process.stdout.write(
    `${JSON.stringify({
      sizeBytes,
      seconds,
      bytesPerSecond: Math.round(sizeBytes / seconds),
      baselineRssMiB: Math.round(baselineRssBytes / MIB),
      peakRssMiB: Math.round(peakRssBytes / MIB),
    })}\n`,
  );

  expect(seconds).toBeGreaterThan(0);
});
