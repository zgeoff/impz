import type { ImpQueries } from '../../platform/db/open-database';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import { readSendProgress } from './read-send-progress';

// The ticket as its reads leave it, `fetched` once they make a whole fetch. The sender cannot tell
// a part that the receiver skips from one it has not reached yet, so only the receiver's accept
// reads this, after its fetch ended.
export async function readSendFetched(
  db: ImpQueries,
  ticket: Readonly<SendTicketRecord>,
): Promise<{
  row: Readonly<SendTicketRecord>;
  annotations: Readonly<Record<string, string>> | null;
} | null> {
  if (ticket.outcome !== null || (ticket.phase !== 'open' && ticket.phase !== 'fetched')) {
    return { row: ticket, annotations: null };
  }

  const progress = await readSendProgress(db, ticket);

  if (progress === null) {
    return null;
  }

  const hasIndex = progress.read.has(progress.indexDigest);

  if (ticket.phase === 'fetched') {
    return hasIndex ? { row: ticket, annotations: progress.annotations } : null;
  }

  for (const blob of progress.closure.values()) {
    if (
      blob.digest !== progress.indexDigest &&
      blob.origin.kind === 'text' &&
      !progress.read.has(blob.digest)
    ) {
      return { row: ticket, annotations: null };
    }
  }

  // an artifact that the receiver holds has none of its parts read, except a part that it shares
  // with an artifact that the receiver read to its end
  const readInFull = progress.artifactParts.filter((parts) =>
    [...parts].every((digest) => progress.read.has(digest)),
  );

  const covered = new Set<string>();

  for (const parts of readInFull) {
    for (const digest of parts) {
      covered.add(digest);
    }
  }

  const isSettled = progress.artifactParts.every((parts) =>
    [...parts].every((digest) => !progress.read.has(digest) || covered.has(digest)),
  );

  if (!isSettled || progress.read.size === 0) {
    return { row: ticket, annotations: null };
  }

  return hasIndex
    ? { row: { ...ticket, phase: 'fetched' }, annotations: progress.annotations }
    : null;
}
