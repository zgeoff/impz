import { expect, onTestFinished, test } from 'bun:test';
import { openPreClaimConversionDatabase } from '../../impd/test-utils/open-pre-claim-conversion-database';
import { runSql } from './run-sql';
import { seedLegacyStagedMove } from './seed-legacy-staged-move';

test('it seeds a staged receive with its reverse ticket and guest service state', async () => {
  const db = await openPreClaimConversionDatabase(() => 0);

  onTestFinished(() => db.destroy());

  await seedLegacyStagedMove(db);

  const imp = await runSql(db, 'SELECT id, move_state, move_ticket_id, claim_key FROM imps');
  const ticket = await runSql(db, 'SELECT id, imp_id, committed_at FROM move_tickets');
  const saved = await runSql(db, 'SELECT imp_id, run, services FROM saved_services');
  const pending = await runSql(db, 'SELECT imp_id, service, attempt FROM unsettled_addresses');

  expect({ imp, ticket, saved, pending }).toStrictEqual({
    imp: [{ id: 'staged', move_state: 'receiving', move_ticket_id: null, claim_key: null }],
    ticket: [{ id: 'ticket', imp_id: 'staged', committed_at: null }],
    saved: [{ imp_id: 'staged', run: 'boot', services: '[]' }],
    pending: [{ imp_id: 'staged', service: 'web', attempt: 'attempt' }],
  });
});
