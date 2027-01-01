import { expect, test } from 'bun:test';
import { hasServicePortUpdate } from './has-service-port-update';

test.each([
  'const change = { servicePorts: {} }; await deps.writeImp(trx, imp, change);',
  'await db.updateTable("imps").set({ service_ports: "{}" }).execute();',
  'await sql`UPDATE imps SET service_ports = ?`.execute(db);',
])('it detects a service port write in %s', (source) => {
  const found = hasServicePortUpdate('services/daemon/src/features/leases/planted.ts', source);

  expect(found).toBeTrue();
});
