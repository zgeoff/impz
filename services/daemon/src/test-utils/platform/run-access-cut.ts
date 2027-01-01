import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import invariant from 'tiny-invariant';
import { CREDENTIAL_TOOLS } from '../../impd/credential-tools';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { requireAnswer } from '../../impd/require-answer';
import type { ImpTransaction } from '../../platform/db/open-database';
import { loadTokenStore } from '../../services/access/auth/token-store';
import { writeApiCall } from '../../services/access/storage/list-api-calls';

const [path, action, moment] = process.argv.slice(2);

invariant(
  path !== undefined && path !== '' && (action === 'token' || action === 'audit'),
  'Expected a database and action.',
);

invariant(moment === 'before' || moment === 'after', 'Expected a commit cut point.');

const db = await openSharedDatabase(path);
const storage = await openStandaloneAccessTables(db);

const createTransaction = db.transaction.bind(db);

db.transaction = function transaction() {
  const builder = createTransaction();
  const execute = builder.execute.bind(builder);

  builder.execute = async <T>(work: (trx: ImpTransaction) => Promise<T>) => {
    await execute(async (trx) => {
      const answer = await work(trx);

      if (moment === 'before') {
        stop();
      }

      return answer;
    });

    return stop();
  };

  return builder;
};

if (action === 'token') {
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

  const updated = await tokens.update('runner', { grantable: [] });

  requireAnswer(updated);
} else {
  await writeApiCall(storage, {
    at: new Date(0),
    procedure: 'tokens.update',
    actor: 'token',
    actorName: 'root',
    impId: null,
    impName: null,
    impProject: null,
    outcome: 'ok',
    durationMs: 0,
    detail: null,
  });
}

function stop(): never {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('The crash cut did not stop the worker.');
}
