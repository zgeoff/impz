import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeArtifactHold } from '../../platform/db/write-artifact-hold';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { toStageKey } from '../../vm/storage/artifacts/to-stage-key';
import { buildHistoryName } from './build-history-name';
import { removeMarkHistory } from './remove-mark-history';

function setupTest() {
  return createTestArtifacts();
}

test('it releases the operation hold and keeps the marked history files a second owner holds', async () => {
  const ctx = await setupTest();

  const operationId = '0193aaaa-bbbb-4ccc-8ddd-eeeeffff0001';
  const stageKey = toStageKey(operationId);

  const directory = await ctx.storage.openStage(stageKey);

  writeFileSync(join(directory, 'delta-0'), 'disk delta');

  const history = await ctx.artifacts.commitStaged({
    kind: 'checkpoint-history',
    origin: { impId: 'ash' },
    operationId,
    name: buildHistoryName(operationId, 'mark'),
    stageKey,
    parts: ['delta-0'],
    meta: {},
    holder: buildOperationHolder(operationId),
  });

  await ctx.db
    .transaction()
    .execute((trx) =>
      writeArtifactHold(trx, history.id, { holder: 'backups:archive', label: 'pending' }),
    );

  await removeMarkHistory(ctx, operationId);

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select(['holder', 'label'])
    .where('artifact_id', '=', history.id)
    .execute();

  expect({ holds, delta: ctx.readStoredFile(history.storageKey, 'delta-0') }).toStrictEqual({
    holds: [{ holder: 'backups:archive', label: 'pending' }],
    delta: 'disk delta',
  });
});
