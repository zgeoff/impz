import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { loadConfig } from '../../config';
import { buildActivityTracker } from '../../imps/imps/activity-tracker';
import { createForwardedPeers } from '../../network/proxy/forwarded-peers';
import { startWakeProxy } from '../../network/proxy/wake-proxy';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { setupLogging } from '../../platform/process/setup-logging';
import { buildMockImpRecord } from '../imps/build-mock-imp-record';
import { seedProjectImp } from '../platform/seed-project-imp';
import { startStubCutStream } from './start-stub-cut-stream';

setupLogging();

const stack = new AsyncDisposableStack();

const dataDir = await mkdtemp(join(tmpdir(), 'cut-proxied-stream-'));

stack.defer(() => rm(dataDir, { recursive: true, force: true }));

const db = await openMigratedCopy(Date.now);

stack.defer(() => db.destroy());

const upstream = startStubCutStream(stack, 'data: first\n\n');

await seedProjectImp({ db }, { name: 'web' });

const imp = buildMockImpRecord({ name: 'web', ip: '127.0.0.1', httpPort: upstream.port });

const proxy = startWakeProxy({
  config: loadConfig({ IMP_DATA_DIR: dataDir }),
  db,
  imps: {
    requireRunning: () => Promise.resolve({ imp, wokeMs: null }),
    tracker: buildActivityTracker(),
    recordRequest: () => Promise.resolve(),
  },
  logger: getImpdLogger('proxy'),
  peers: createForwardedPeers(Date.now),
  ports: { proxy: 0, slot: () => 0 },
});

stack.defer(() => proxy.stop());

const listener = proxy.startListener({
  port: 0,
  hostname: '127.0.0.1',
  route: () => ({ kind: 'imp', label: 'web' }),
});

stack.defer(() => listener.stop(true));

const response = await fetch(`http://127.0.0.1:${String(listener.port)}/rpc/records/follow`);

const reader = response.body?.getReader();

invariant(reader);

await reader.read();

upstream.cut();

const next = await toSettledResult(reader.read());

const outcome = next.status === 'fulfilled' ? 'more' : readCode(next.reason);

process.stdout.write(`${JSON.stringify({ client: outcome })}\n`);

await stack.disposeAsync();

process.exit(0);

function readCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : String(error);
}
