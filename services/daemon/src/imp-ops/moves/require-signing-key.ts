import type { PeerSigner } from '../../features/moves/peers/peer-signer';
import type { ImpQueries } from '../../platform/db/open-database';
import { MoveRequestError } from './move-request-error';
import type { PeerCaller } from './types';

// Refuses unless the key that signed the request is still one of the issuer's keys, as read in
// `queries`, which a transaction passes so the check and its write see one state.
export async function requireSigningKey(
  signer: Pick<PeerSigner, 'readIssuer'>,
  queries: ImpQueries,
  caller: PeerCaller,
): Promise<void> {
  const record = await signer.readIssuer(caller.issuer, queries);

  if (record === null || !record.keys.some((key) => key.x === caller.keyX)) {
    throw new MoveRequestError('UNAUTHORIZED', 'the key that signed this request is not trusted');
  }
}
