import { expect, test } from 'bun:test';
import { requireSignedSend } from './require-signed-send';

test.each([
  { row: 'no send', send: undefined },
  {
    row: 'a send that never reached its target',
    send: { peer_url: null, ticket: null, peer_issuer: null },
  },
  {
    row: 'a send with no ticket yet',
    send: { peer_url: 'http://t:1', ticket: null, peer_issuer: null },
  },
  { row: 'a signed send', send: { peer_url: 'http://t:1', ticket: 'a.b', peer_issuer: 'host:a' } },
])('it accepts $row', (row) => {
  expect(() => {
    requireSignedSend({ name: 'dev', project: null }, row.send);
  }).not.toThrow();
});

test('it refuses a send that reached its target before moves were signed, and says to resume it', () => {
  expect(() => {
    requireSignedSend(
      { name: 'dev', project: null },
      { peer_url: 'http://t:1', ticket: 'a.b', peer_issuer: null },
    );
  }).toThrow('began before moves were signed');
});
