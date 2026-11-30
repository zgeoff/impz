import { expect, test } from 'bun:test';
import { buildHostPortsTable } from './build-host-ports-table';

test('it builds the nft table with the listed host ports in its input chain', () => {
  const table = buildHostPortsTable({ hostTcpPorts: [9418, 8080], tap: 'imp7' });

  expect(table).toContain('    tcp dport { 9418, 8080 } accept\n    drop\n');
  expect(table).toContain('"imp7"');
});
