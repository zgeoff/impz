// The sender of the peer fetch bench: it publishes a set of random bytes and serves its signed
// routes over HTTP on a loopback port, until the parent writes a line to its stdin. The parent,
// measure-peer-fetch.ts, starts it under `bun test`, because the hosts come from test utils.
import { onTestFinished, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { claimFreePorts } from '@zgeoff/testing/process';
import { createSetPeer } from '../src/test-utils/imp-ops/create-set-peer';
import { PEER_BENCH_HOSTS } from './peer-bench-hosts';
import { readBenchEnv } from './read-bench-env';
import { readPeakRssMiB, resetPeakRss } from './read-peak-rss-mib';
import { writeRandomFile } from './write-random-file';

test('it serves a set of random bytes over HTTP until the parent is done', async () => {
  const parentDir = join(readBenchEnv('PEER_BENCH_DATA_DIR'), 'sender');

  mkdirSync(parentDir, { recursive: true });

  const port = claimFreePorts(1).take();

  const peer = await createSetPeer({
    parentDir,
    processes: PEER_BENCH_HOSTS,
    url: `http://127.0.0.1:${String(port)}`,
  });

  await peer.source.seed.impDisk('imp-a', '');

  writeRandomFile(
    peer.source.storage.resolveImpPaths('imp-a').disk,
    Number(readBenchEnv('PEER_BENCH_BYTES')),
  );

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

  // the setup copies and hashes the whole file, and the figure is for the serving that follows
  resetPeakRss();

  const server = Bun.serve({
    port,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch: (request) => peer.respond(request),
  });

  onTestFinished(() => server.stop(true));

  process.stdout.write(
    `${JSON.stringify({
      url: server.url.origin,
      ticket: peer.ticket,
      issuer: peer.senderHost.issuer,
    })}\n`,
  );

  await Bun.stdin.stream().getReader().read();

  process.stdout.write(`${JSON.stringify({ peakRssMiB: readPeakRssMiB() })}\n`);
});
