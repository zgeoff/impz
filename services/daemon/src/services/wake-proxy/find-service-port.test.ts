import { expect, test } from 'bun:test';
import { findServicePort } from './find-service-port';

test.each([
  { service: 'web', port: 8081 },
  { service: 'api', port: undefined },
  { service: 'constructor', port: undefined },
])('it finds port $port for service $service of an imp with only web', (row) => {
  expect(findServicePort({ servicePorts: { web: 8081 } }, row.service)).toBe(row.port);
});
