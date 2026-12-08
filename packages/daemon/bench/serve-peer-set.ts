// The sender of the peer fetch bench: a test impd that publishes a set of random bytes to `peer`,
// records the send ticket that lets the receiver read it, and serves the signed routes from its own API
// server until the parent writes a line to its stdin. The parent, measure-peer-fetch.ts, starts it.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { createImp, updateImpMove } from '../src/platform/db/list-imps';
import { buildMockNewImp } from '../src/test-utils/imps/build-mock-new-imp';
import { PEER_BENCH_MESSAGES } from './peer-bench-messages';
import { readBenchEnv } from './read-bench-env';
import { readJsonLines } from './read-json-lines';
import { readPeakRssMiB, resetPeakRss } from './read-peak-rss-mib';
import { writeRandomFile } from './write-random-file';

const TICKET = 't1.secret';
const SET_NAME = 'move/t1';
const HOLDER = 'set:move/t1';

await using stack = new AsyncDisposableStack();

const dataDir = join(readBenchEnv('PEER_BENCH_DATA_DIR'), 'sender');

mkdirSync(dataDir, { recursive: true });

const stdin = readJsonLines(Bun.stdin.stream());

const receiverLine = await stdin.readNext();

const receiver = PEER_BENCH_MESSAGES.receiverKey.parse(receiverLine);

// impd takes a peer's read only from a tailnet address or one in IMP_MOVE_TEST_CIDR, and a
// loopback address is neither, so the API listens on a private address of this host
const address = pickPrivateAddress(networkInterfaces());
const ports = claimFreePorts(1, { cleanup: 'manual' });

stack.defer(ports.release);

const port = ports.take();
const url = `http://${address}:${String(port)}`;

// a token of this run's own, because the API listens off loopback
const host = await startTestImpd(stack, {
  dataDir,
  rootToken: randomUUID(),
  env: {
    IMP_API_PORT: String(port),
    IMP_PEER_URL: url,
    IMP_E2E: '1',
    IMP_MOVE_TEST_CIDR: `${address}/32`,
  },
  boundaries: { apiHostname: address },
});

await host.client.hosts.trust({ name: 'receiver', key: receiver.key });

await createImp(host.db, buildMockNewImp({ id: 'imp-a', name: 'imp-a' }));
await updateImpMove(host.db, 'imp-a', 'sending');

await host.storage.createImpDisk('imp-a', { kind: 'empty' });

writeRandomFile(
  host.storage.resolveImpPaths('imp-a').disk,
  Number(readBenchEnv('PEER_BENCH_BYTES')),
);

const created = await host.artifacts.createArtifact({
  kind: 'move-disk',
  origin: { impId: 'imp-a' },
  source: { kind: 'imp-disk', impId: 'imp-a' },
  holder: HOLDER,
});

invariant(created.kind === 'created', 'the move-disk was refused');

await host.impd.governed.artifactSets.publishSet({
  name: SET_NAME,
  repository: 'peer',
  artifactIds: [created.artifact.id],
  holder: HOLDER,
  annotations: {},
});

await host.moves.recordSendTicket({ impId: 'imp-a', peerIssuer: receiver.issuer, ticket: TICKET });

const own = await host.client.hosts.readKey();

// the setup copies and hashes the whole file, and the figure is for the serving that follows
resetPeakRss();

process.stdout.write(
  `${JSON.stringify({ url, issuer: own.issuer, key: own.key, ticket: TICKET })}\n`,
);

await stdin.readNext();

process.stdout.write(`${JSON.stringify({ peakRssMiB: readPeakRssMiB() })}\n`);

// a private IPv4 address of this host, one on the loopback device first, so that a request from
// this host to it comes from the same address
function pickPrivateAddress(interfaces: ReturnType<typeof networkInterfaces>): string {
  const addresses = Object.values(interfaces)
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && isPrivate(entry.address))
    .toSorted((first, second) => Number(second.internal) - Number(first.internal));

  const picked = addresses[0]?.address;

  if (picked === undefined) {
    throw new Error('this host has no private IPv4 address for the sender to listen on');
  }

  return picked;
}

function isPrivate(candidate: string): boolean {
  const [first = 0, second = 0] = candidate.split('.').map(Number);

  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}
