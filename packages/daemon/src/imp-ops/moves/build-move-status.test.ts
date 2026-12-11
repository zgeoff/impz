import { expect, test } from 'bun:test';
import { buildMoveStatus } from './build-move-status';

test.each([
  {
    name: 'a ticket with no outcome of a sending imp',
    moveState: 'sending' as const,
    outcome: null,
    expected: { ticketId: 'ticket-1', phase: 'open', outcome: null, peer: 'host:receiver' },
  },
  {
    name: 'an aborted ticket of an imp that is no longer marked',
    moveState: null,
    outcome: 'aborted' as const,
    expected: { ticketId: 'ticket-1', phase: 'open', outcome: 'aborted', peer: 'host:receiver' },
  },
  {
    name: 'an aborted ticket of an earlier move, while a new move has marked the imp',
    moveState: 'sending' as const,
    outcome: 'aborted' as const,
    expected: undefined,
  },
  {
    name: 'a moved ticket of an imp that is moved',
    moveState: 'moved' as const,
    outcome: 'moved' as const,
    expected: { ticketId: 'ticket-1', phase: 'open', outcome: 'moved', peer: 'host:receiver' },
  },
  {
    name: 'a moved ticket of an earlier move, on an imp that came back and is not marked',
    moveState: null,
    outcome: 'moved' as const,
    expected: undefined,
  },
  {
    name: 'a moved ticket of an earlier move, while a new move has marked the imp',
    moveState: 'sending' as const,
    outcome: 'moved' as const,
    expected: undefined,
  },
])('#buildMoveStatus reports $name', (row) => {
  const status = buildMoveStatus({
    imp: { moveState: row.moveState },
    received: undefined,
    ticket: {
      id: 'ticket-1',
      imp_id: 'imp-1',
      imp_name: 'dev',
      imp_project: null,
      set_name: 'set-1',
      peer_issuer: 'host:receiver',
      phase: 'open',
      secret_sha256: 'x',
      issued_at: 1,
      expires_at: 2,
      done_requested_at: null,
      done_at: null,
      outcome: row.outcome,
    },
  });

  expect(status.set).toStrictEqual(row.expected);
});

test('#buildMoveStatus reports the receive of a receiving imp', () => {
  const status = buildMoveStatus({
    imp: { moveState: 'receiving' },
    ticket: undefined,
    received: { id: 'r1', peer_issuer: 'host:sender' },
  });

  expect(status).toStrictEqual({
    state: 'receiving',
    receive: { ticketId: 'r1', peer: 'host:sender' },
  });
});
