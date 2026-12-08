// The receiver of the peer fetch bench: it fetches the set that serve-peer-set.ts serves, over
// HTTP, and prints the time of the fetch and the peak memory of this process. The parent,
// measure-peer-fetch.ts, starts it under `bun test`, because the hosts come from test utils.
import { test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createSetPeer } from '../src/test-utils/imp-ops/create-set-peer';
import { PEER_BENCH_HOSTS } from './peer-bench-hosts';
import { readBenchEnv } from './read-bench-env';
import { readPeakRssMiB } from './read-peak-rss-mib';

test('it fetches a set of random bytes from the sender over HTTP', async () => {
  const parentDir = join(readBenchEnv('PEER_BENCH_DATA_DIR'), 'receiver');

  mkdirSync(parentDir, { recursive: true });

  const peer = await createSetPeer({ parentDir, processes: PEER_BENCH_HOSTS });

  const startedAtMs = performance.now();

  await peer.target.sets.fetchSet({
    name: 'move/t1',
    repository: {
      kind: 'peer',
      url: readBenchEnv('PEER_BENCH_URL'),
      issuer: peer.senderHost.issuer,
      ticket: readBenchEnv('PEER_BENCH_TICKET'),
    },
    holder: 'set:move/t1',
    tags: 'drop',
  });

  const seconds = (performance.now() - startedAtMs) / 1000;

  process.stdout.write(`${JSON.stringify({ seconds, peakRssMiB: readPeakRssMiB() })}\n`);
});
