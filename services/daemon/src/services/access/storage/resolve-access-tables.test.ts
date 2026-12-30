import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import invariant from 'tiny-invariant';
import { listGrantNames } from '../../../platform/db/create-checked-grant';
import { createImp, readImpByName } from '../../../platform/db/list-imps';
import { buildMockTokenRecord } from '../../../test-utils/identity/build-mock-token-record';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createCheckedGrant } from '../../../test-utils/platform/create-checked-grant';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { loadTokenStore } from '../auth/token-store';
import { listApiCalls } from './list-api-calls';
import { writeTokenRecord } from './list-token-records';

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

  let impId: string;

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

    invariant(secret, 'The fixture owns the registry secret.');

    const token = buildMockTokenRecord({
      id: 'runner',
      name: 'runner',
      grants: [{ scope: 'manage', on: { names: ['dev-*'] } }],
      grantable: [{ name: 'registry', generation: secret.generation }],
    });

    const imp = await createImp(db, buildMockNewImp({ name: 'dev-one' }));

    impId = imp.id;

    await writeTokenRecord(db, token, []);
    await createCheckedGrant(db, { impId, secretName: 'registry', authority: null });
    await updateImpMove(db, impId, 'sending');
  } finally {
    await db.destroy();
  }

  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../../../test-utils/platform/run-access-cut.ts'),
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
    const tokens = await loadTokenStore({
      db: recovered,
      hostId: 'crash-fixture',
      rootToken: 'fixture-root-token',
      now: Date.now,
      onRemove: () => {},
      removeGrants: () => Promise.resolve(),
      isFileKey: () => false,
    });

    const token = tokens.findById('runner');

    const grants = await listGrantNames(recovered, impId);
    const audits = await listApiCalls(recovered, null, 10, null);
    const imp = await readImpByName(recovered, 'dev-one');

    const names = row.hasGrant ? ['registry'] : [];

    expect({
      signal: child.signalCode,
      token: token?.grantable.map((secret) => secret.name),
      grants,
      audits: audits.length,
      move: imp?.moveState,
    }).toStrictEqual({
      signal: 'SIGKILL',
      token: names,
      grants: names,
      audits: row.audits,
      move: 'sending',
    });
  } finally {
    await recovered.destroy();
  }
});
