import type { PeerSigner } from '../../features/moves/peers/peer-signer';
import { ImpdError } from '../../platform/errors/impd-error';

// Returns the target host's issuer when this host trusts it, and refuses a call without one
export async function requirePeerIssuer(
  signer: Pick<PeerSigner, 'readIssuer'>,
  peer: string | undefined,
): Promise<string> {
  if (peer === undefined) {
    throw new ImpdError('BAD_REQUEST', {
      message: "this call needs the target host's issuer as peer: upgrade the impz CLI",
    });
  }

  const record = await signer.readIssuer(peer);

  if (record === null) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `${peer} is not a trusted host here: run impz hosts trust with its key on this host`,
    });
  }

  return peer;
}
