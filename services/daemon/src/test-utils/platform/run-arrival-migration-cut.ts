import { Worker } from 'node:worker_threads';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { openHostDatabase } from '../../impd/open-host-database';

const [path, cut, migration] = Bun.argv.slice(2);

invariant(path !== undefined);
invariant(cut === 'marker' || cut === 'commit');
invariant(migration !== undefined);

const StatementSchema = z.object({ sql: z.string(), bindings: z.array(z.unknown()) });
const WriteReplySchema = z.object({ result: z.object({ numAffectedRows: z.bigint() }) });
const sendMessage = Worker.prototype.postMessage;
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

      this.once('message', async (reply: unknown) => {
        const written = WriteReplySchema.parse(reply);

        invariant(!insertsMarker || written.result.numAffectedRows === 1n);

        this.prependOnceListener('exit', () => {
          console.log(`worker exited after ${cut}`);
        });

        await this.terminate();
      });
    }
  }

  sendMessage.call(this, message, transfer);
};

const db = await openHostDatabase(path, Date.now);

await db.destroy();
