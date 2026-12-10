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
])('#buildMoveStatus reports $name', (row) => {
  const status = buildMoveStatus({
    imp: { moveState: row.moveState },
    task: undefined,
    row: undefined,
    last: undefined,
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

test.each([
  { name: 'a set ticket', kind: 'set' as const, expected: { ticketId: 'r1', peer: 'host:sender' } },
  { name: 'a stream ticket', kind: 'stream' as const, expected: undefined },
])('#buildMoveStatus reports the receive of $name on a receiving imp', (row) => {
  const status = buildMoveStatus({
    imp: { moveState: 'receiving' },
    task: undefined,
    row: undefined,
    last: undefined,
    ticket: undefined,
    received: { id: 'r1', kind: row.kind, peer_issuer: 'host:sender' },
  });

  expect(status.receive).toStrictEqual(row.expected);
});
