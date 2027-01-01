import { expect, onTestFinished, test } from 'bun:test';
import { rmSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { buildImpdLog } from '../../impd/build-impd-log';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createUpstreamResolver } from './create-upstream-resolver';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-upstreams-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directoryPath: directory };
}

test('it sends every host to its real origin while the file is missing', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();
  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));
  const upstream = resolve('api.github.com');

  expect(upstream).toStrictEqual({ origin: 'https://api.github.com', ca: null });
  expect(logs).toBeEmpty();
});

test('it sends a listed host to its test origin, trusting the file CA beside the roots', async () => {
  const ctx = await setupTest();

  writeFileSync(
    join(ctx.directoryPath, 'upstreams.json'),
    JSON.stringify({
      ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      upstreams: { 'api.github.com': 'https://172.17.0.1:9443' },
    }),
  );

  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));

  expect(resolve('api.github.com')).toStrictEqual({
    origin: 'https://172.17.0.1:9443',
    ca: [...rootCertificates, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----'],
  });
});

test('it strips a trailing slash from a test origin', async () => {
  const ctx = await setupTest();

  writeFileSync(
    join(ctx.directoryPath, 'upstreams.json'),
    JSON.stringify({
      ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      upstreams: { 'api.github.com': 'https://172.17.0.1:9443/' },
    }),
  );

  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));

  expect(resolve('api.github.com').origin).toBe('https://172.17.0.1:9443');
});

test('it sends a host the file does not list to its real origin', async () => {
  const ctx = await setupTest();

  writeFileSync(
    join(ctx.directoryPath, 'upstreams.json'),
    JSON.stringify({
      ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      upstreams: { 'api.github.com': 'https://172.17.0.1:9443' },
    }),
  );

  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));

  expect(resolve('github.com')).toStrictEqual({ origin: 'https://github.com', ca: null });
});

test('it logs a load once while the file keeps its mtime', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  writeFileSync(
    join(ctx.directoryPath, 'upstreams.json'),
    JSON.stringify({
      ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      upstreams: {
        'api.github.com': 'https://172.17.0.1:9443',
        'github.com': 'https://172.17.0.1:9444',
      },
    }),
  );

  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));

  resolve('api.github.com');
  resolve('github.com');

  expect(logs).toStrictEqual([
    `WARNING impd.broker test upstreams from ${join(ctx.directoryPath, 'upstreams.json')} stand in for api.github.com, github.com`,
  ]);
});

test('it reads the file again once its mtime changes', async () => {
  const ctx = await setupTest();

  writeFileSync(
    join(ctx.directoryPath, 'upstreams.json'),
    JSON.stringify({
      ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      upstreams: { 'api.github.com': 'https://172.17.0.1:9443' },
    }),
  );

  utimesSync(join(ctx.directoryPath, 'upstreams.json'), 1000, 1000);

  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));

  resolve('api.github.com');

  writeFileSync(
    join(ctx.directoryPath, 'upstreams.json'),
    JSON.stringify({
      ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      upstreams: { 'api.github.com': 'https://172.17.0.1:9555' },
    }),
  );

  utimesSync(join(ctx.directoryPath, 'upstreams.json'), 2000, 2000);

  expect(resolve('api.github.com').origin).toBe('https://172.17.0.1:9555');
});

test('it reads a file again after it was gone, though its mtime is the old one', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  const content = JSON.stringify({
    ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
    upstreams: { 'api.github.com': 'https://172.17.0.1:9443' },
  });

  writeFileSync(join(ctx.directoryPath, 'upstreams.json'), content);
  utimesSync(join(ctx.directoryPath, 'upstreams.json'), 1000, 1000);

  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));

  resolve('api.github.com');
  rmSync(join(ctx.directoryPath, 'upstreams.json'));
  resolve('api.github.com');
  writeFileSync(join(ctx.directoryPath, 'upstreams.json'), content);
  utimesSync(join(ctx.directoryPath, 'upstreams.json'), 1000, 1000);
  resolve('api.github.com');

  expect(logs).toStrictEqual([
    `WARNING impd.broker test upstreams from ${join(ctx.directoryPath, 'upstreams.json')} stand in for api.github.com`,
    `WARNING impd.broker test upstreams from ${join(ctx.directoryPath, 'upstreams.json')} stand in for api.github.com`,
  ]);
});

test('it logs an invalid file and sends every host to its real origin', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  writeFileSync(
    join(ctx.directoryPath, 'upstreams.json'),
    JSON.stringify({
      ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
      upstreams: { 'api.github.com': 'http://172.17.0.1:9443' },
    }),
  );

  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));
  const upstream = resolve('api.github.com');

  expect(upstream).toStrictEqual({ origin: 'https://api.github.com', ca: null });

  expect(logs).toStrictEqual([
    `WARNING impd.broker ignoring ${join(ctx.directoryPath, 'upstreams.json')}: [\\n  {\\n    "code": "invalid_format",\\n    "format": "url",\\n    "note": "Invalid protocol",\\n    "pattern": "^https$",\\n    "path": [\\n      "upstreams",\\n      "api.github.com"\\n    ],\\n    "message": "Invalid URL"\\n  }\\n]`,
  ]);
});

test('it logs a file that is not JSON and sends every host to its real origin', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  writeFileSync(join(ctx.directoryPath, 'upstreams.json'), '{not json');

  const path = join(ctx.directoryPath, 'upstreams.json');
  const resolve = createUpstreamResolver(path, buildImpdLog('broker'));
  const upstream = resolve('api.github.com');

  expect(upstream).toStrictEqual({ origin: 'https://api.github.com', ca: null });

  expect(logs).toStrictEqual([
    `WARNING impd.broker ignoring ${join(ctx.directoryPath, 'upstreams.json')}: JSON Parse error: Expected '}'`,
  ]);
});
