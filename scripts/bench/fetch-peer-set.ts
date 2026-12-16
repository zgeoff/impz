// The receiver of the peer fetch bench, which measure-peer-fetch.ts starts: a test impd that fetches
// the set of serve-peer-set.ts through its own artifact sets, from the sender's API server, and
// prints the time of the fetch and the peak memory of this process.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { PEER_BENCH_MESSAGES } from './peer-bench-messages';
import { readBenchEnv } from './read-bench-env';
import { readJsonLines } from './read-json-lines';
import { readPeakRssMiB, resetPeakRss } from './read-peak-rss-mib';

await using stack = new AsyncDisposableStack();

const dataDir = join(readBenchEnv('PEER_BENCH_DATA_DIR'), 'receiver');

mkdirSync(dataDir, { recursive: true });

const host = await startTestImpd(stack, { dataDir, rootToken: randomUUID() });
const own = await host.client.hosts.readKey();

process.stdout.write(`${JSON.stringify({ issuer: own.issuer, key: own.key })}\n`);

const stdin = readJsonLines(Bun.stdin.stream());

const senderLine = await stdin.readNext();

const sender = PEER_BENCH_MESSAGES.senderReady.parse(senderLine);

await host.client.hosts.trust({ name: 'sender', key: sender.key });

// the figure is for the fetch alone, without impd's startup
resetPeakRss();

const [ticketId = '', ticketSecret = ''] = sender.ticket.split('.');

// the receiver keeps the secret of the ticket, as an open call leaves it
await host.db
  .insertInto('move_tickets')
  .values({
    id: ticketId,
    secret_sha256: '',
    kind: 'set',
    set_secret: ticketSecret,
    name: 'bench',
    bytes: 0,
    imp_id: null,
    issued_at: Date.now(),
    stream_by: Date.now() + 30 * 60 * 1000,
    stream_used_at: null,
    receipt: null,
    commit_until: null,
    committed_at: null,
    slot: null,
    peer_issuer: sender.issuer,
    project: null,
  })
  .execute();

const startedAtMs = performance.now();

const fetched = await host.impd.governed.artifactSets.fetchSet({
  name: 'move/t1',
  repository: { kind: 'peer', url: sender.url, issuer: sender.issuer, ticketId },
  holder: 'set:move/t1',
  tags: 'drop',
});

const seconds = (performance.now() - startedAtMs) / 1000;

invariant(fetched.artifacts.length === 1, 'the set held one move-disk');

process.stdout.write(`${JSON.stringify({ seconds, peakRssMiB: readPeakRssMiB() })}\n`);
