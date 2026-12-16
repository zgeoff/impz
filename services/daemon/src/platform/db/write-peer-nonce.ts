import type { ImpDatabase, ImpQueries } from './open-database';

// how long a nonce is kept: the 60 s that a request may be old, with a margin
const PEER_NONCE_KEEP_MS = 70_000;
const PEER_MAX_AGE_MS = 60_000;
const PEER_MAX_AHEAD_MS = 5000;

// the live nonces one issuer may hold
const PEER_NONCE_LIMIT = 20_000;

export type PeerNonceOutcome = 'written' | 'stale' | 'ahead' | 'replayed' | 'full';

interface PeerNonce {
  readonly issuer: string;
  readonly nonce: string;

  // when the request says it was made, in ms
  readonly createdAtMs: number;
}

// Checks the request's age by the clock read inside the transaction, then writes the nonce. The
// same issuer and nonce twice is a replay, and an issuer at its limit of live nonces gets none
// until some expire. Expired rows go on each write.
export function writePeerNonce(
  db: ImpDatabase,
  peerNonce: Readonly<PeerNonce>,
  now: () => number,
): Promise<PeerNonceOutcome> {
  return db.transaction().execute((trx) => writePeerNonceIn(trx, peerNonce, now()));
}

// The same write in a transaction that the caller owns, so the nonce is kept or dropped with the
// caller's other writes. `at` is the clock as read inside that transaction.
export async function writePeerNonceIn(
  trx: ImpQueries,
  peerNonce: Readonly<PeerNonce>,
  at: number,
): Promise<PeerNonceOutcome> {
  if (at - peerNonce.createdAtMs > PEER_MAX_AGE_MS) {
    return 'stale';
  }

  if (peerNonce.createdAtMs - at > PEER_MAX_AHEAD_MS) {
    return 'ahead';
  }

  await trx.deleteFrom('peer_nonces').where('expires_at', '<=', at).execute();

  const live = await trx
    .selectFrom('peer_nonces')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('issuer', '=', peerNonce.issuer)
    .executeTakeFirstOrThrow();

  if (live.count >= PEER_NONCE_LIMIT) {
    // a repeat of a live nonce is a replay, even when the issuer is at its limit
    const held = await trx
      .selectFrom('peer_nonces')
      .select('nonce')
      .where('issuer', '=', peerNonce.issuer)
      .where('nonce', '=', peerNonce.nonce)
      .executeTakeFirst();

    return held === undefined ? 'full' : 'replayed';
  }

  const inserted = await trx
    .insertInto('peer_nonces')
    .values({
      issuer: peerNonce.issuer,
      nonce: peerNonce.nonce,
      expires_at: at + PEER_NONCE_KEEP_MS,
    })
    .onConflict((conflict) => conflict.doNothing())
    .executeTakeFirst();

  return inserted.numInsertedOrUpdatedRows === 0n ? 'replayed' : 'written';
}
