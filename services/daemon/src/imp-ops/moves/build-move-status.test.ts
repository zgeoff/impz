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
    imp: { id: 'imp-1', name: 'dev', project: null, moveTicketId: null, moveState: row.moveState },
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
    imp: { id: 'imp-1', name: 'dev', project: null, moveTicketId: 'r1', moveState: 'receiving' },
    ticket: undefined,
    received: {
      id: 'r1',
      peer_issuer: 'host:sender',
      kind: 'set',
      stream_used_at: 1,
      committed_at: null,
      imp_id: 'imp-1',
      name: 'dev',
      project: null,
    },
  });

  expect(status).toStrictEqual({
    state: 'receiving',
    receive: { ticketId: 'r1', peer: 'host:sender' },
  });
});

test.each([
  { reason: 'a different ticket', change: { id: 'previous' } },
  { reason: 'a replacement with the same name', change: { imp_id: 'previous' } },
  { reason: 'a different name', change: { name: 'oak' } },
  { reason: 'another project', change: { project: 'yard' } },
  { reason: 'a ticket that expired before the first read', change: { stream_used_at: null } },
  { reason: 'a finished receipt', change: { committed_at: 2 } },
  { reason: 'a stream ticket', change: { kind: 'stream' as const } },
])('#buildMoveStatus shows no receipt for $reason', (row) => {
  const status = buildMoveStatus({
    imp: { id: 'imp-1', name: 'elm', project: 'grove', moveTicketId: 'r1', moveState: 'receiving' },
    ticket: undefined,
    received: {
      id: 'r1',
      peer_issuer: 'host:sender',
      kind: 'set',
      stream_used_at: 1,
      committed_at: null,
      imp_id: 'imp-1',
      name: 'elm',
      project: 'grove',
      ...row.change,
    },
  });

  expect(status).toStrictEqual({ state: 'receiving' });
});
