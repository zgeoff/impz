import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createForwarder } from '../../features/credential-broker/tls/create-forwarder';
import { buildImpdLog } from '../../impd/build-impd-log';
import { createSendWithCA } from '../../platform/http/send-with-ca';
import { setupLogging } from '../../platform/process/setup-logging';
import { buildMockCredential } from '../services/build-mock-credential';
import { startStubCutStream } from '../services/start-stub-cut-stream';

setupLogging(['imp']);

const stack = new AsyncDisposableStack();

const upstream = startStubCutStream(stack, 'data: first\n\n');

const forward = createForwarder({
  now: Date.now,
  fetch: createSendWithCA(fetch),
  log: buildImpdLog('broker'),
  impId: 'imp-1',
  impName: 'web',
  host: 'api.example.com',
  findCredential: () =>
    Promise.resolve(
      buildMockCredential({
        headers: { authorization: 'Bearer real' },
        origin: 'https://api.example.com',
      }),
    ),
  rejectCredential: () => Promise.resolve(false),
  resolveUpstream: () => ({ origin: `http://127.0.0.1:${String(upstream.port)}`, ca: null }),
  recordAudit: () => {},
});

const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, fetch: forward });

stack.defer(() => server.stop(true));

const response = await fetch(`http://127.0.0.1:${String(server.port)}/v1/events`, {
  headers: { host: 'api.example.com' },
});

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
