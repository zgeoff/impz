import { hookSQLiteStatements } from '@zgeoff/mcp-auth/testing';
import * as z from 'zod';
import type { DirectImpDatabase } from '../../core/events/open-imp-database';

// Observe SQLite independently of the Kysely plugin that selects a write. Read the effects
// before a rollback erases them, so a cut before write two differs from one after write one.
export function buildOperationTrace(db: DirectImpDatabase) {
  db.sqlite.run(`
    create temp table operation_trace (effect text not null);
    create temp trigger trace_queue after insert on operations begin
      insert into operation_trace values (new.kind || ' ' || new.state);
    end;
    create temp trigger trace_end after update of state on operations
    when new.state != old.state begin
      insert into operation_trace values (new.kind || ' ' || new.state);
    end;
    create temp trigger trace_step after update on operation_steps begin
      insert into operation_trace values (new.name || ' ' || case
        when new.undo_record is old.undo_record then new.state
        when old.undo_record is null then 'undo'
        else 'replace undo' end);
    end;
  `);

  const Effects = z.array(z.object({ effect: z.string() }));

  const changes = db.sqlite.query(
    'select effect from operation_trace where rowid > ? order by rowid',
  );

  const writes: string[] = [];
  const rolledBack: number[] = [];
  const cursor = { committed: 0 };

  hookSQLiteStatements(db.sqlite, (statement) => {
    const isRollback = /^rollback\b(?!\s+(?:transaction\s+)?to\b)/iu.test(statement);

    if (!isRollback && !/^commit\b/iu.test(statement)) {
      return;
    }

    const effects = Effects.parse(changes.all(cursor.committed));

    if (effects.length === 0) {
      return;
    }

    writes.push(effects.map((row) => row.effect).join(', '));

    if (isRollback) {
      rolledBack.push(writes.length);
    } else {
      cursor.committed += effects.length;
    }
  });

  return { read: () => ({ writes: [...writes], rolledBack: [...rolledBack] }) };
}
