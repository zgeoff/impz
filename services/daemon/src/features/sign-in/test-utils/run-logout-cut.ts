import { join } from 'node:path';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import type { LoggedDatabase } from '../../../core/events/open-imp-database';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';

const [dataDir, clockMs, cookie, moment] = process.argv.slice(2);

invariant(dataDir !== undefined && cookie !== undefined, 'Expected a data folder and a cookie.');
invariant(moment === 'before' || moment === 'after', 'Expected a commit cut point.');

await using stack = new AsyncDisposableStack();

const harness = await startTestImpd(stack, {
  dataDir,
  rootToken: 'root-token',
  frozenClockMs: Number(clockMs),
  openDatabase: (now) => openSharedDatabase(join(dataDir, 'impd.sqlite'), now),
  wrapDatabase: (db) => withCut(db, moment),
});

await harness.impd.api.app.handle(
  new Request('http://impd.test/rpc/auth/logout', {
    method: 'POST',
    headers: { origin: 'http://impd.test', 'content-type': 'application/json', cookie },
    body: '{}',
  }),
);

throw new Error('The logout did not reach the cut.');

function withCut(db: LoggedDatabase, at: 'before' | 'after'): LoggedDatabase {
  const createTransaction = db.transaction.bind(db);

  db.transaction = function transaction() {
    const builder = createTransaction();
    const execute = builder.execute.bind(builder);

    builder.execute = async <T>(work: (trx: ImpTransaction) => Promise<T>) => {
      const done = await execute(async (trx) => {
        const answer = await work(trx);
        const ended = await trx.selectFrom('ended_sessions').select('id').executeTakeFirst();

        if (ended !== undefined && at === 'before') {
          stop();
        }

        return { answer, didEnd: ended !== undefined };
      });

      return done.didEnd ? stop() : done.answer;
    };

    return builder;
  };

  return db;
}

function stop(): never {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('The cut did not stop impd.');
}
