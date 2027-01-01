import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { loadConfig } from '../../config';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { setupLogging } from '../../platform/process/setup-logging';
import { createForwardedPeers } from '../../services/wake-proxy/forwarded-peers';
import { seedProjectImp } from '../platform/seed-project-imp';
import { buildMockImpRoute } from './build-mock-imp-route';
import { startStubCutStream } from './start-stub-cut-stream';
import { startTestWakeProxy } from './start-test-wake-proxy';

setupLogging(['imp']);

const stack = new AsyncDisposableStack();

const dataDir = await mkdtemp(join(tmpdir(), 'cut-proxied-stream-'));

stack.defer(() => rm(dataDir, { recursive: true, force: true }));

const db = await openMigratedCopy(Date.now);

stack.defer(() => db.destroy());

const upstream = startStubCutStream(stack, 'data: first\n\n');

const row = await seedProjectImp({ db }, { name: 'web' });

const imp = { ...row, ip: '127.0.0.1', httpPort: upstream.port };

const proxy = startTestWakeProxy({
  config: loadConfig({ IMP_DATA_DIR: dataDir }),
  db,
  imps: {
    openGuest: () => Promise.resolve({ imp, wokeMs: null, available: true, end: () => {} }),
  },
  logger: getImpdLogger('proxy'),
  peers: createForwardedPeers(Date.now),
  ports: { proxy: 0, slot: () => 0 },
});

stack.defer(() => proxy.stop());

const listener = proxy.listen({
  port: 0,
  hostname: '127.0.0.1',
  route: () => buildMockImpRoute({ id: imp.id, label: 'web' }),
});

stack.defer(() => listener.close('now'));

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
