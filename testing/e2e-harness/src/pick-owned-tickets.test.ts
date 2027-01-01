import { expect, test } from 'bun:test';
import { pickOwnedTickets } from './pick-owned-tickets';

test.each([
  { moves: [], owned: 'e2e-x-dev', tickets: [] },
  {
    moves: [
      { ticket: 'ticket-1', imp: { name: 'e2e-x-dev' } },
      { ticket: 'ticket-2', imp: { name: 'other' } },
    ],
    owned: 'e2e-x-dev',
    tickets: ['ticket-1'],
  },
  {
    moves: [
      { ticket: 'ticket-1', imp: { name: 'e2e-x-dev' } },
      { ticket: 'ticket-2', imp: { name: 'e2e-x-dev' } },
    ],
    owned: 'e2e-x-dev',
    tickets: ['ticket-1', 'ticket-2'],
  },
  { moves: [{ ticket: 'ticket-1', imp: { name: 'other' } }], owned: 'e2e-x-dev', tickets: [] },
])('it picks the tickets of the moves of $owned from $moves.length moves', (row) => {
  expect(pickOwnedTickets(row.moves, (name) => name === row.owned)).toStrictEqual([...row.tickets]);
});
