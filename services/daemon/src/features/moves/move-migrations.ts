const SHARED_COLUMNS = `
  id text primary key not null,
  imp_id text not null,
  peer text not null,
  why text,
  left_behind text not null,
  changed_at_ms integer not null
`;

// no reference to the imp: a ticket stays when its imp goes
export const MOVE_MIGRATIONS = {
  '001_create_tickets': [
    `CREATE TABLE send_tickets (
      ${SHARED_COLUMNS},
      phase text not null check (phase in ('preparing', 'offered', 'moved', 'removing', 'removed', 'aborted')),
      move_index text,
      rights text
    ) STRICT`,
    `CREATE TABLE receive_tickets (
      ${SHARED_COLUMNS},
      phase text not null check (phase in ('fetching', 'asking', 'here', 'done', 'dropping', 'dropped'))
    ) STRICT`,
  ],
};
