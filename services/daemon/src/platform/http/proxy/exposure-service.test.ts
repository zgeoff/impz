import { expect, mock, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { loadConfig } from '../../../config';
import { requireImpChange } from '../../../services/access/principal/require-imp-change';
import { writeTokenRecord } from '../../../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../../test-utils/identity/build-mock-token-record';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { buildQueryGate } from '../../../test-utils/platform/build-query-gate';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { createTestImpRightsWriter } from '../../../test-utils/platform/create-test-imp-rights-writer';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedImpExposure } from '../../../test-utils/platform/seed-imp-exposure';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedProjectImp } from '../../../test-utils/platform/seed-project-imp';
import { createImage } from '../../db/create-image';
import { createImp, readImpById } from '../../db/list-imps';
import type { ImpTarget } from '../../db/read-imp-by-target';
import { readPublicImp } from '../../db/read-public-imp';
import { toImpAttributes } from '../../db/to-imp-attributes';
import { buildCredentialHash } from './build-credential-hash';
import { createExposureService } from './exposure-service';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db };
}

test('#expose refuses when the host has no domain', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({}).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await expect(
    exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'public imps need IMP_DOMAIN and IMP_PUBLIC_IP on the host',
  });
});

test('#expose refuses when the host has a domain but no public IP', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await expect(
    exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('#expose refuses an imp that does not exist', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  await expect(
    exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' }),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'imp web not found',
  });
});

test('#expose refuses an imp that is moving', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'sending');

  await expect(
    exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' }),
  ).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('#expose refuses an imp a move marks between its read and its write', async () => {
  const ctx = await setupTest();

  const gate = buildQueryGate('imps');

  const exposure = createExposureService({
    db: gate.wrap(ctx.db),
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  gate.arm();

  const exposed = exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' });

  await gate.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  gate.release();

  await expect(exposed).rejects.toMatchObject({ code: 'MOVING' });
});

test.each(['expose', 'unexpose'] as const)(
  'it rechecks a caller whose live imp scope narrows before %s writes',
  async (action) => {
    const ctx = await setupTest();

    const gate = buildQueryGate('imps');

    const exposure = createExposureService({
      db: gate.wrap(ctx.db),
      writeImpRights: createTestImpRightsWriter(ctx.db),
      https: loadConfig({
        IMP_DOMAIN: 'imp.example.com',
        IMP_DNS_PROVIDER: 'cloudflare',
        IMP_DNS_API_TOKEN: 'unused',
        IMP_PUBLIC_IP: '203.0.113.7',
      }).https,
      updateRecords: () => Promise.resolve(null),
      now: createFakeClock().now,
    });

    const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

    const imp = await createImp(
      ctx.db,
      buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
    );

    const before = action === 'unexpose' ? { auth: 'none' as const, user: null, hash: null } : null;

    await seedImpExposure(ctx.db, imp.id, before);

    const token = buildMockTokenRecord();

    await writeTokenRecord(ctx.db, token, []);

    const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });

    const target: ImpTarget = {
      kind: 'name',
      name: 'web',
      caller,
      checkHeld: (live, current) => {
        requireImpChange(live, {
          current: toImpAttributes(current),
          becomes: null,
          reference: 'web',
          scope: 'manage',
        });
      },
    };

    gate.arm();

    const changed =
      action === 'expose'
        ? exposure.expose({ name: target, auth: 'none' })
        : exposure.unexpose(target);

    await gate.reached;

    await runSql(ctx.db, 'UPDATE tokens SET grants = ? WHERE id = ?', [
      JSON.stringify([{ on: { projects: ['elsewhere'] }, scope: 'manage' }]),
      token.id,
    ]);

    gate.release();

    await expect(changed).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const current = await readPublicImp(ctx.db, 'web');

    expect(current?.stored ?? null).toStrictEqual(before);
  },
);

test('#expose prevents a later move mark once the public exposure commits', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' });

  await expect(updateImpMove(ctx.db, imp.id, 'sending')).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });

  const publicImp = await readPublicImp(ctx.db, 'web');

  expect(publicImp?.id).toBe(imp.id);
});

test('#expose makes a token imp public with a fresh credential shown once', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: true, error: null, at: 0 }),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'token' });

  expect(result).toStrictEqual({
    url: 'https://web.imp.example.com',
    auth: 'token',
    user: null,
    credential: expect.toSatisfy((credential: string) => /^[\w\-]{43}$/v.test(credential)),
  });
});

test('#expose stores only the hash of the credential it shows', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: true, error: null, at: 0 }),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'token' });
  const found = await readPublicImp(ctx.db, 'web');

  expect(found?.stored).toStrictEqual({
    auth: 'token',
    user: null,
    hash: buildCredentialHash(result.credential ?? ''),
  });
});

test('#expose gives basic auth the user imp when the request names none', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: true, error: null, at: 0 }),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'basic' });

  expect(result.user).toBe('imp');
});

test('#expose gives basic auth the user the request names', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: true, error: null, at: 0 }),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await exposure.expose({
    name: { kind: 'name', name: 'web' },
    auth: 'basic',
    user: 'ann',
  });

  expect(result.user).toBe('ann');
});

test('#expose makes an imp public with no credential for no auth', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: true, error: null, at: 0 }),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' });

  expect(result).toStrictEqual({
    url: 'https://web.imp.example.com',
    auth: 'none',
    user: null,
    credential: null,
  });
});

test('#expose updates the records once', async () => {
  const ctx = await setupTest();

  const updateRecords = mock(() => Promise.resolve({ isOk: true, error: null, at: 0 }));

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords,
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' });

  expect(updateRecords).toHaveBeenCalledOnce();
});

test('#expose warns when the record write fails', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: false, error: 'Cloudflare 403', at: 0 }),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'token' });

  expect(result.warning).toBe(
    'the DNS record for web.imp.example.com is not written yet (Cloudflare 403); impd tries again every 10 minutes',
  );
});

test('#expose still makes the imp public when the record write fails', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: false, error: 'Cloudflare 403', at: 0 }),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' });

  const found = await readPublicImp(ctx.db, 'web');

  expect(found?.stored).toStrictEqual({ auth: 'none', user: null, hash: null });
});

test('#expose names an unknown error when the failed record write gives none', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: false, error: null, at: 0 }),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' });

  expect(result.warning).toBe(
    'the DNS record for web.imp.example.com is not written yet (unknown error); impd tries again every 10 minutes',
  );
});

test('#expose gives no warning when there is no HTTPS service to write records', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const result = await exposure.expose({ name: { kind: 'name', name: 'web' }, auth: 'none' });

  expect(result.warning).toBeUndefined();
});

test('#unexpose takes the imp off the internet', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({}).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  const unexposed = await exposure.unexpose({ kind: 'name', name: 'web' });

  expect(unexposed.publicAuth).toBeNull();
});

test('#unexpose updates the records once', async () => {
  const ctx = await setupTest();

  const updateRecords = mock(() => Promise.resolve(null));

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({}).https,
    updateRecords,
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  await exposure.unexpose({ kind: 'name', name: 'web' });

  expect(updateRecords).toHaveBeenCalledOnce();
});

test('#unexpose refuses an imp that does not exist', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({}).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  await expect(exposure.unexpose({ kind: 'name', name: 'web' })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#unexpose refuses an imp that is moving', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({}).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await updateImpMove(ctx.db, imp.id, 'sending');

  await expect(exposure.unexpose({ kind: 'name', name: 'web' })).rejects.toMatchObject({
    code: 'MOVING',
  });
});

test('#unexpose refuses an imp a move marks between its read and its write', async () => {
  const ctx = await setupTest();

  const gate = buildQueryGate('imps');

  const exposure = createExposureService({
    db: gate.wrap(ctx.db),
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({}).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  gate.arm();

  const unexposed = exposure.unexpose({ kind: 'name', name: 'web' });

  await gate.reached;
  await updateImpMove(ctx.db, imp.id, 'sending');

  gate.release();

  await expect(unexposed).rejects.toMatchObject({ code: 'MOVING' });
});

test('#expose serves an imp in a project at its host label and warns by that host', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve({ isOk: false, error: 'DNS down', at: 0 }),
    now: createFakeClock().now,
  });

  const imp = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const exposed = await exposure.expose({
    name: { kind: 'resolved', imp },
    auth: 'none',
  });

  expect(exposed).toStrictEqual({
    url: 'https://pr-142--shop.imp.example.com',
    auth: 'none',
    user: null,
    credential: null,
    warning:
      'the DNS record for pr-142--shop.imp.example.com is not written yet (DNS down); impd tries again every 10 minutes',
  });
});

test('#expose refuses a caller whose token was removed and leaves the imp as it was', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });
  const name = { kind: 'name', name: 'web', caller } as const;
  const refused = exposure.expose({ name, auth: 'none' });

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const after = await readImpById(ctx.db, imp.id);

  expect(after).toStrictEqual(imp);
});

test('#unexpose refuses a caller whose token was removed and leaves the imp as it was', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });
  const name = { kind: 'name', name: 'web', caller } as const;
  const refused = exposure.unexpose(name);

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const after = await readImpById(ctx.db, imp.id);

  expect(after).toStrictEqual(imp);
});

test('#expose reads the caller first in the transaction that writes the exposure', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const name = { kind: 'name', name: 'web', caller } as const;
  const log = buildStatementLog(ctx.db);

  await exposure.expose({ name, auth: 'none' });

  expect(log.readWriteTransaction('imps').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#unexpose reads the caller first in the transaction that writes the exposure', async () => {
  const ctx = await setupTest();

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({}).https,
    updateRecords: () => Promise.resolve(null),
    now: createFakeClock().now,
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'web', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpExposure(ctx.db, imp.id, { auth: 'none', user: null, hash: null });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const name = { kind: 'name', name: 'web', caller } as const;
  const log = buildStatementLog(ctx.db);

  await exposure.unexpose(name);

  expect(log.readWriteTransaction('imps').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test.each([
  {
    title: 'a warning when the record write fails',
    records: { isOk: false, error: 'Cloudflare 403', at: 0 },
    expected:
      'the DNS record for pr-142.imp.example.com is not written yet (Cloudflare 403); impd tries again every 10 minutes',
  },
  {
    title: 'no warning when the record write succeeds',
    records: { isOk: true, error: null, at: 0 },
    expected: null,
  },
])('#writeRecords returns $title', async (row) => {
  const ctx = await setupTest();

  const updateRecords = mock(() => Promise.resolve(row.records));

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
      IMP_PUBLIC_IP: '203.0.113.7',
    }).https,
    updateRecords,
    now: createFakeClock().now,
  });

  const warning = await exposure.writeRecords('pr-142');

  expect([warning, updateRecords.mock.calls.length]).toStrictEqual([row.expected, 1]);
});

test('#writeRecords writes nothing on a host with no public IP', async () => {
  const ctx = await setupTest();

  const updateRecords = mock(() => Promise.resolve(null));

  const exposure = createExposureService({
    db: ctx.db,
    writeImpRights: createTestImpRightsWriter(ctx.db),
    https: loadConfig({
      IMP_DOMAIN: 'imp.example.com',
      IMP_DNS_PROVIDER: 'cloudflare',
      IMP_DNS_API_TOKEN: 'unused',
    }).https,
    updateRecords,
    now: createFakeClock().now,
  });

  const warning = await exposure.writeRecords('pr-142');

  expect([warning, updateRecords.mock.calls.length]).toStrictEqual([null, 0]);
});
