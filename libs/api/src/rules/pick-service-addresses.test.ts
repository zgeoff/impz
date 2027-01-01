import { expect, test } from 'bun:test';
import { pickServiceAddresses } from './pick-service-addresses';

test('it gives the HTTPS address of each service that has one, and the local address of the others', () => {
  const picked = pickServiceAddresses([
    { kind: 'local', url: 'http://web.imp.localhost:7080', service: null },
    { kind: 'local', url: 'http://api--web.imp.localhost:7080', service: 'api' },
    { kind: 'local', url: 'http://docs--web.imp.localhost:7080', service: 'docs' },
    { kind: 'https', url: 'https://web.imp.example.com', service: null },
    { kind: 'https', url: 'https://api--web.imp.example.com', service: 'api' },
  ]);

  expect(picked).toStrictEqual([
    { kind: 'https', url: 'https://api--web.imp.example.com', service: 'api' },
    { kind: 'local', url: 'http://docs--web.imp.localhost:7080', service: 'docs' },
  ]);
});
