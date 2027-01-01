import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import type { CompiledQuery, KyselyPlugin } from 'kysely';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { ImpEventLog } from '../../platform/db/create-imp-event-log';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

type Boundary =
  | { readonly kind: 'commit' | 'write' }
  | { readonly kind: 'driver'; readonly method: string };

type KillPoint = Boundary & { readonly moment: 'before' | 'after' };

// `writes` holds the statements of the commit at the point, and is empty at any other point
export type StopAt = number | ((point: KillPoint, writes: readonly CompiledQuery[]) => boolean);

export function buildKillPoints(stopAt: StopAt) {
  const trace: KillPoint[] = [];
  const state = { armed: false, active: 0 };

  const controller = new AbortController();

  const stopped = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<never>();

  const rollback = new Error('the interrupted transaction rolls back');

  const unwound = Promise.withResolvers<never>();
  const parked = unwound.promise;

  ignoreRejection(interrupted.promise, 'a kill outside a transaction has no rollback listener');
  ignoreRejection(parked, 'a kill may leave no call parked');

  const finish = () => {
    if (controller.signal.aborted && state.active === 0) {
      stopped.resolve();
    }
  };

  const stop = () => {
    controller.abort();
    interrupted.reject(rollback);

    finish();
  };

  const pass = (point: KillPoint, writes: readonly CompiledQuery[] = []) => {
    if (!state.armed || controller.signal.aborted) {
      return;
    }

    trace.push(point);

    if (typeof stopAt === 'number' ? trace.length === stopAt : stopAt(point, writes)) {
      stop();
    }
  };

  const runTracked = async <T>(run: () => Promise<T>): Promise<T> => {
    if (controller.signal.aborted) {
      return parked;
    }

    state.active += 1;

    const outcome = await toSettledResult(Promise.try(run));

    state.active -= 1;

    finish();

    if (controller.signal.aborted) {
      return parked;
    }

    if (outcome.status === 'rejected') {
      throw outcome.reason;
    }

    return outcome.value;
  };

  const withBoundary = <T>(boundary: Boundary, run: () => Promise<T>): Promise<T> => {
    pass({ ...boundary, moment: 'before' });

    return runTracked(async () => {
      try {
        return await run();
      } finally {
        pass({ ...boundary, moment: 'after' });
      }
    });
  };

  const wrapDatabase = (db: LoggedDatabase): LoggedDatabase => {
    if (controller.signal.aborted) {
      return db;
    }

    // A plugin gives the copy its own executor. The next impd keeps the original executor.
    const passthrough: KyselyPlugin = {
      transformQuery: (args) => args.node,
      transformResult: (args) => Promise.resolve(args.result),
    };

    const wrapped = db.withPlugin(passthrough);
    const executor = wrapped.getExecutor();
    const executeQuery = executor.executeQuery.bind(executor);

    executor.executeQuery = (query, options) => {
      if (controller.signal.aborted) {
        return parked;
      }

      const run = () => executeQuery(query, options);

      return isWrite(query) ? withBoundary({ kind: 'write' }, run) : runTracked(run);
    };

    const log: ImpEventLog = {
      ...db.log,
      write: (entry, at) => withBoundary({ kind: 'write' }, () => db.log.write(entry, at)),
    };

    const transaction = () => {
      const builder = db.transaction();
      const execute = builder.execute.bind(builder);

      builder.execute = <T>(run: (trx: ImpTransaction) => Promise<T>): Promise<T> =>
        runTracked(async () => {
          const writes: CompiledQuery[] = [];

          const value = await execute(async (trx) => {
            if (controller.signal.aborted) {
              throw rollback;
            }

            const queries = trx.getExecutor();
            const runQuery = queries.executeQuery.bind(queries);

            queries.executeQuery = (query, options) => {
              if (controller.signal.aborted) {
                return parked;
              }

              if (isWrite(query)) {
                writes.push(query);
              }

              return runQuery(query, options);
            };

            // Reject only the callback Kysely awaits. The application's callback stays parked
            // inside its interrupted call, so its catch and finally blocks cannot run.
            const result = await Promise.race([run(trx), interrupted.promise]);

            if (writes.length > 0) {
              pass({ kind: 'commit', moment: 'before' }, writes);
            }

            if (controller.signal.aborted) {
              throw rollback;
            }

            return result;
          });

          if (writes.length > 0) {
            pass({ kind: 'commit', moment: 'after' }, writes);
          }

          return value;
        });

      return builder;
    };

    return Object.assign(wrapped, { log, transaction });
  };

  return {
    trace,
    arm: () => {
      state.armed = true;
    },
    disarm: () => {
      state.armed = false;
    },

    // kills the program between two points
    stop,
    stopped: stopped.promise,
    hasStopped: () => controller.signal.aborted,
    unwind: () => {
      unwound.reject(new Error('the killed program unwinds'));
    },
    wrapDatabase,

    // a call that is no point itself, yet never goes on once the program is dead
    runCall: runTracked,
    wrapCall: <T>(method: string, run: (signal: AbortSignal) => Promise<T>) =>
      withBoundary({ kind: 'driver', method }, () => run(controller.signal)),
  };
}

function isWrite(query: CompiledQuery): boolean {
  return (
    query.query.kind === 'InsertQueryNode' ||
    query.query.kind === 'UpdateQueryNode' ||
    query.query.kind === 'DeleteQueryNode' ||
    (query.query.kind === 'RawNode' && isRawWrite(query.sql))
  );
}

const SQL_TOKENS =
  /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[(),]|[a-z_][a-z_0-9$]*/giu;

const WRITE_COMMANDS = new Set(['insert', 'replace', 'update', 'delete']);

function isRawWrite(statement: string): boolean {
  let depth = 0;
  let hasWith = false;
  let hasBody = false;

  for (const [token] of statement.matchAll(SQL_TOKENS)) {
    if (token.startsWith('--') || token.startsWith('/*')) {
      continue;
    }

    if (token === '(') {
      depth += 1;
      continue;
    }

    if (token === ')') {
      depth -= 1;

      if (depth === 0) {
        hasBody = true;
      }

      continue;
    }

    if (depth !== 0) {
      continue;
    }

    const word = token.toLowerCase();

    if (!hasWith) {
      if (word !== 'with') {
        return WRITE_COMMANDS.has(word);
      }

      hasWith = true;
      continue;
    }

    if (word === ',') {
      hasBody = false;
      continue;
    }

    if (hasBody && (word === 'select' || word === 'values' || WRITE_COMMANDS.has(word))) {
      return WRITE_COMMANDS.has(word);
    }
  }

  return false;
}
