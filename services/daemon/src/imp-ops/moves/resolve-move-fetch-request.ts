import type { ArtifactSets } from '../../features/moves/sets/types';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { countTicketLengths, readTicketWarm } from './move-ticket-warm';

type FetchRequest = Parameters<ArtifactSets['fetchSet']>[0];

// The fetch of a ticket's set from its sender, bounded by what the ticket approved, taking only the
// index whose header the receiver checked
export function resolveMoveFetchRequest(
  row: Readonly<MoveTicketRow>,
  target: Readonly<{ url: string; issuer: string }>,
  indexDigest: string,
  holder: FetchRequest['holder'],
): FetchRequest {
  const historyBytes = row.checkpoint_bytes;
  const streamBytes = row.format === 'zfs-stream' ? row.stream_bytes : null;
  const diskBytes = row.disk_bytes ?? row.bytes;

  return {
    name: `move/${row.id}`,
    repository: { kind: 'peer', url: target.url, issuer: target.issuer, ticketId: row.id },
    holder,
    tags: 'drop',

    // The set declares the disk's length, which a sparse disk's data stays far under, or its
    // stream's bound, and the lengths of the memory and the drive that the ticket approved. A
    // stream's quota holds its room, and the files take the rest.
    maxBytes: countTicketLengths(streamBytes ?? diskBytes, readTicketWarm(row)) + historyBytes,
    roomBytes: row.bytes - historyBytes - (streamBytes ?? 0),
    isRoomHeld: true,
    ...(streamBytes !== null && { stream: { quotaBytes: streamBytes, diskBytes } }),
    history: { layers: row.checkpoints, maxBytes: historyBytes },
    indexDigest,
  };
}
