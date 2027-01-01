import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { readImpByName } from '../core/rows/list-imps';
import { loadTokenStore } from '../services/access/auth/token-store';
import { listApiCalls } from '../services/access/storage/list-api-calls';
import { buildMockNewImp } from '../test-utils/imps/build-mock-new-imp';
import { createImp } from '../test-utils/platform/create-imp';
import { updateImpMove } from '../test-utils/platform/seed-move-claim';
import { seedSecret } from '../test-utils/platform/seed-secret';
import { buildMockTokenRecord } from '../test-utils/services/build-mock-token-record';
import { listGrants } from '../test-utils/services/list-grants';
import { seedGrant } from '../test-utils/services/seed-grant';
import { writeTokenRecord } from '../test-utils/services/write-token-record';
import { CREDENTIAL_TOOLS } from './credential-tools';
import { openStandaloneAccessTables } from './open-standalone-access-tables';

test.each([
  { action: 'token', moment: 'before', hasGrant: true, audits: 0 },
  { action: 'token', moment: 'after', hasGrant: false, audits: 0 },
  { action: 'audit', moment: 'before', hasGrant: true, audits: 0 },
  { action: 'audit', moment: 'after', hasGrant: true, audits: 1 },
])('it recovers access rows when killed $moment the $action commit', async (row) => {
  const directory = await mkdtemp(join(tmpdir(), 'impz-access-cut-'));

  onTestFinished(() => rm(directory, { force: true, recursive: true }));

  const path = join(directory, 'imp.sqlite');

  const db = await openSharedDatabase(path);

  try {
    const secret = await seedSecret(
      { db },
      {
        name: 'registry',
        kind: 'static',
        valueFile: 'fixture',
        rules: [],
      },
    );

    const token = buildMockTokenRecord({
      id: 'runner',
      name: 'runner',
      grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
      grantable: [{ name: 'registry', generation: secret.generation }],
    });

    const imp = await createImp(db, buildMockNewImp({ name: 'dev-one' }));

    await writeTokenRecord(db, token, []);
    await seedGrant({ db }, 'dev-one', 'registry');
    await updateImpMove(db, imp.id, 'sending');
  } finally {
    await db.destroy();
  }

  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../test-utils/platform/run-access-cut.ts'),
      path,
      row.action,
      row.moment,
    ],
    { stdout: 'ignore', stderr: 'inherit' },
  );

  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  });

  await child.exited;

  const recovered = await openSharedDatabase(path);

  try {
    const storage = await openStandaloneAccessTables(recovered);

    const tokens = await loadTokenStore({
      tools: CREDENTIAL_TOOLS,
      storage,
      hostId: 'crash-fixture',
      rootToken: 'fixture-root-token',
      now: Date.now,
      onRemove: () => {},
      removeGrants: () => Promise.resolve(),
      isFileKey: () => false,
    });

    const token = tokens.findById('runner');

    const grants = await listGrants({ db: recovered }, 'dev-one');
    const audits = await listApiCalls(storage, null, 10, null);
    const imp = await readImpByName(recovered, 'dev-one');

    const names = row.hasGrant ? ['registry'] : [];

    expect({
      signal: child.signalCode,
      token: token?.grantable.map((secret) => secret.name),
      grants: grants.map((grant) => grant.secret),
      audits: audits.length,
      claimed: imp?.claim?.refusal.code,
    }).toStrictEqual({
      signal: 'SIGKILL',
      token: names,
      grants: names,
      audits: row.audits,
      claimed: 'MOVING',
    });
  } finally {
    await recovered.destroy();
  }
});
