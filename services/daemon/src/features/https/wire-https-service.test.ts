import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { network } from '@impz/shared/test-utils/network';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { listPublicImpNames } from '../../platform/db/read-public-imp';
import {
  buildCredentialHash,
  createPublicScope,
} from '../../platform/http/proxy/build-credential-hash';
import { createPublicLimits } from '../../platform/http/proxy/public-limits';
import { createStubCloudflareApi } from '../../test-utils/network/create-stub-cloudflare-api';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImpExposure } from '../../test-utils/platform/seed-imp-exposure';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { wireHttpsService } from './wire-https-service';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-wire-https-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const database = await createTestDatabase();

  const clock = createFakeClock();

  const deps = {
    dataDir: directory,
    clock,
    fetch,
    proxy: {
      listen: () => {
        throw new Error('no certificate arrives, so no listener starts');
      },
      findLabel: () => Promise.resolve(undefined),
    },
    readTailscale: null,
    readServePorts: () => Promise.resolve([]),
    listPublicImps: () => listPublicImpNames(database.db),
    followPublicRemoval: () => () => {},
    publicScope: createPublicScope(() => Promise.resolve(undefined), createPublicLimits(clock.now)),
  };

  return { directoryPath: directory, db: database.db, database, deps };
}

test('it says at start that DNS records and certificates wait for a DNS token file it cannot read', async () => {
  const ctx = await setupTest();

  const tokenPath = join(ctx.directoryPath, 'dns-api-token');

  const service = wireHttpsService({
    ...ctx.deps,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'file', path: tokenPath }, apiUrl: null },
      acmeDirectory: 'http://127.0.0.1:1/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: null,
    },
  });

  onTestFinished(() => service.stop());

  const logs = captureImpdLogs();

  service.start();

  await waitFor(() => {
    expect(logs).toContain(
      `WARNING impd.https cannot read the DNS API token from ${tokenPath}: ENOENT; DNS records and certificates wait until it holds a token`,
    );
  });
});

test('it points the public record of an imp in a project at its host label, and none at its bare name', async () => {
  const ctx = await setupTest();

  const api = createStubCloudflareApi({ tokens: ['cf-token'] });

  network.use(...api.handlers);

  await api.zones.create({ id: 'z1', name: 'imp.test' });

  const imp = await seedProjectImp(ctx.database, { name: 'pr-142', project: 'shop' });

  await seedImpExposure(ctx.db, imp.id, {
    auth: 'token',
    user: null,
    hash: buildCredentialHash('secret'),
  });

  const service = wireHttpsService({
    ...ctx.deps,
    config: {
      domain: 'imp.test',
      apiHost: 'imp.test',
      httpsPort: 0,
      httpPort: 0,
      dns: { provider: 'cloudflare', token: { kind: 'value', value: 'cf-token' }, apiUrl: null },
      acmeDirectory: 'http://127.0.0.1:1/directory',
      acmeEmail: null,
      acmeCaFile: null,
      public: { ip: '203.0.113.7', httpsPort: 0, httpPort: 0 },
    },
  });

  onTestFinished(() => service.stop());

  const status = await service.updatePublicRecords();

  expect(status.isOk).toBeTrue();

  expect(api.readRecords().map((record) => [record.name, record.content])).toStrictEqual([
    ['pr-142--shop.imp.test', '203.0.113.7'],
  ]);
});
