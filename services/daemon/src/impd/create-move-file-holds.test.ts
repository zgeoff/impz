import { expect, test } from 'bun:test';
import { createOpenHolds } from '../core/files/create-open-holds';
import { createMoveFileHolds } from './create-move-file-holds';

test('it names one holder for every file of a ticket', () => {
  const holds = createMoveFileHolds({ openHolds: createOpenHolds() });

  expect<string>(holds.buildTicketHolder('ticket-a')).toBe('set:ticket/ticket-a');
});
