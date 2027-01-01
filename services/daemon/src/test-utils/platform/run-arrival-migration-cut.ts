import { Worker } from 'node:worker_threads';
import { createBackgroundWork } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { openImpDatabase } from '../../core/events/open-imp-database';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { CORE_MIGRATIONS } from '../../platform/db/run-migrations';

const [path, cut, migration, parts] = Bun.argv.slice(2);

invariant(path !== undefined);
invariant(cut === 'marker' || cut === 'commit');
invariant(migration !== undefined);
invariant(parts === undefined || parts === 'registered');

const StatementSchema = z.object({ sql: z.string(), bindings: z.array(z.unknown()) });
const WriteReplySchema = z.object({ result: z.object({ numAffectedRows: z.bigint() }) });
const sendMessage = Object.getOwnPropertyDescriptors(Worker.prototype).postMessage.value;

invariant(sendMessage !== undefined);

const background = createBackgroundWork({
  onError(error, label) {
    console.error(label, error);
    process.exit(1);
  },
});

let sentMarker = false;

// The real worker has executed the statement when it replies. Drop that reply in this
// subprocess and terminate the worker before the driver can issue another statement.
Worker.prototype.postMessage = function postMessage(
  this: Worker,
  message: unknown,
  transfer?: Parameters<typeof sendMessage>[1],
) {
  const parsed = StatementSchema.safeParse(message);

  if (parsed.success) {
    const statement = parsed.data;

    const insertsMarker =
      statement.sql.startsWith('insert into "kysely_migration"') &&
      statement.bindings[0] === migration;

    const commitsMigration = sentMarker && statement.sql === 'COMMIT';

    sentMarker ||= insertsMarker;

    if (cut === 'marker' ? insertsMarker : commitsMigration) {
      this.removeAllListeners('message');

      this.once('message', (reply: unknown) => {
        const written = WriteReplySchema.parse(reply);

        invariant(!insertsMarker || written.result.numAffectedRows === 1n);

        this.prependOnceListener('exit', () => {
          console.log(`worker exited after ${cut}`);
        });

        background.run('terminate the SQLite worker', () => this.terminate());
      });
    }
  }

  sendMessage.call(this, message, transfer);
};

const registry = parts === 'registered' ? REGISTERED_MIGRATIONS : CORE_MIGRATIONS;

const migrations = Object.fromEntries(
  Object.entries(registry).filter(([name]) => name <= migration),
);

const db = await openImpDatabase(path, Date.now, () => process.exit(1), migrations);

await db.destroy();
