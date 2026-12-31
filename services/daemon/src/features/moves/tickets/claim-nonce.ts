import { buildRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { Tables } from '../../../core/tables/tables';
import type { Trx } from '../../../core/tables/types';
import type { Rows } from '../generated-tables';

const MAX_AGE_MS = 60_000;
const MAX_AHEAD_MS = 5000;

// the 60 s that a call may be old, with a margin
const KEEP_MS = 70_000;

// the live nonces that one host may have
const NONCE_LIMIT = 20_000;

export interface CallNonce {
  readonly issuer: string;
  readonly nonce: string;

  // when the call says it was signed
  readonly createdAtMs: number;
}

// Stores the nonce of a signed call in the transaction of the write that it asks for, so a call that
// changed nothing can come again, and one that did can't.
export async function claimNonce(
  tables: Tables<Rows>,
  trx: Trx,
  atMs: number,
  call: CallNonce,
): Promise<Refused | null> {
  if (atMs - call.createdAtMs > MAX_AGE_MS) {
    return buildRefused('UNAUTHORIZED', 'the request is too old; check the clocks of both hosts');
  }

  if (call.createdAtMs - atMs > MAX_AHEAD_MS) {
    return buildRefused(
      'UNAUTHORIZED',
      'the request is dated ahead of this host; check the clocks of both hosts',
    );
  }

  const nonces = () => tables.select(trx).from('peer_nonces');

  const expired = await nonces().where('expiresAtMs', '<=', atMs).list();

  for (const row of expired) {
    await tables.remove(trx, 'peer_nonces', { issuer: row.issuer, nonce: row.nonce });
  }

  const held = await nonces().where('issuer', '=', call.issuer).list();

  if (held.some((row) => row.nonce === call.nonce)) {
    return buildRefused('REPLAYED', 'this request was sent before');
  }

  if (held.length >= NONCE_LIMIT) {
    return buildRefused('TOO_MANY_REQUESTS', 'too many requests from this host');
  }

  await tables.insert(trx, 'peer_nonces', {
    issuer: call.issuer,
    nonce: call.nonce,
    expiresAtMs: atMs + KEEP_MS,
  });

  return null;
}
