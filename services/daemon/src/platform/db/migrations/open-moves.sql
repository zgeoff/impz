-- Each open move of a database that v9.0.0-rc.16 wrote, with the way to settle it on that release.
-- An imp's mark, its ticket and its start are one move. impd reads this before it migrates, and
-- deploy/upgrade.sh reads it on the host that still runs.
WITH
  marks AS (
    SELECT i.id, coalesce(i.project || '/', '') || i.name AS ref, i.move_state, (
      SELECT t.id FROM move_send_tickets t
      JOIN move_send_outcomes o ON o.ticket_id = t.id AND o.outcome = 'moved'
      WHERE t.imp_id = i.id AND t.done_at IS NULL
    ) AS ticket_id
    FROM imps i WHERE i.move_state IS NOT NULL
  ),
  sends AS (
    SELECT t.id, t.imp_id, t.imp_name FROM move_send_tickets t
    WHERE NOT EXISTS (SELECT 1 FROM move_send_outcomes o WHERE o.ticket_id = t.id)
  ),
  -- A failed receive can leave a ticket that nothing takes up again. Its params name the ticket,
  -- because an ended operation loses its retry key after a day. An unread ticket is over at its
  -- deadline, and impd removes it up to a minute later.
  receives AS (
    SELECT t.id, t.imp_id, t.name FROM move_tickets t
    WHERE t.committed_at IS NULL
      AND (t.stream_used_at IS NOT NULL OR t.stream_by >= unixepoch('subsec') * 1000)
      AND NOT EXISTS (
        SELECT 1 FROM operations o
        WHERE o.kind = 'move-receive' AND o.params ->> 'ticketId' = t.id
          AND o.state NOT IN ('queued', 'running')
      )
  ),
  arrivals AS (
    SELECT t.id, t.name FROM move_tickets t
    WHERE t.committed_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM operations o
      WHERE o.kind = 'move-receive' AND o.params ->> 'ticketId' = t.id
        AND o.state IN ('queued', 'running')
    )
  ),
  starts AS (
    SELECT id, target_id AS imp_id FROM operations
    WHERE kind = 'move-start' AND state IN ('queued', 'running')
  ),
  problems AS (
    SELECT 1 AS part, id, 'imp ' || ref || ' (' || id || ') ' || CASE
      WHEN move_state = 'sending' THEN
        'is moving to another host: wait until it has moved, or run impz move ' || ref || ' <host> --abort'
      WHEN move_state = 'receiving' THEN
        'is arriving from another host: wait until it arrives or is removed'
      WHEN move_state = 'moved' AND ticket_id IS NULL THEN
        'is marked as moved and no ticket says where: look for it on your other hosts, run impz move '
          || ref || ' <host> --abort, then impz remove ' || ref || ' if another host has it'
      WHEN move_state = 'moved' THEN
        'has moved, and the other host has not confirmed it yet (ticket ' || ticket_id
          || '): keep both hosts up until this copy is gone'
      ELSE
        'has the move mark "' || move_state
          || '", which impd never writes: restore a database copy from before the mark'
    END AS problem
    FROM marks
    UNION ALL
    SELECT 2, id, 'ticket ' || id || ' still offers imp ' || imp_name || ' (' || imp_id
      || ') to another host: wait up to a day for the offer to end'
    FROM sends WHERE NOT EXISTS (SELECT 1 FROM marks WHERE marks.id = sends.imp_id)
    UNION ALL
    SELECT 3, id, 'ticket ' || id || ' waits for imp ' || name
      || ' from another host: wait until it arrives or the ticket ends'
    FROM receives WHERE NOT EXISTS (SELECT 1 FROM marks WHERE marks.id = receives.imp_id)
    UNION ALL
    SELECT 4, id, 'operation ' || id || ' is starting to move imp ' || coalesce(imp_id, 'with no ID')
      || ': wait until it ends'
    FROM starts
    WHERE NOT EXISTS (SELECT 1 FROM marks WHERE marks.id = starts.imp_id)
      AND NOT EXISTS (SELECT 1 FROM sends WHERE sends.imp_id = starts.imp_id)
    UNION ALL
    SELECT 5, id, 'ticket ' || id || ' brought imp ' || name
      || ', and the host that sent it has not heard yet: keep both hosts up until it has'
    FROM arrivals
  )
SELECT problem FROM problems ORDER BY part, id;
