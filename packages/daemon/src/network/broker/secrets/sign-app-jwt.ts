import { createPrivateKey, sign } from 'node:crypto';

const BACKDATE_S = 60;
const LIFETIME_S = 9 * 60;

// GitHub asks for an RS256 JWT that lives at most 10 minutes, and the issued-at time backdated for
// clock drift.
export function signAppJwt(privateKey: string, clientId: string, at: number): string {
  const issuedAt = Math.floor(at / 1000) - BACKDATE_S;
  const header = encodeSegment({ alg: 'RS256', typ: 'JWT' });

  const claims = encodeSegment({
    iat: issuedAt,
    exp: issuedAt + BACKDATE_S + LIFETIME_S,
    iss: clientId,
  });

  const key = createPrivateKey(privateKey);

  if (key.asymmetricKeyType !== 'rsa') {
    throw new Error('the private key is not an RSA key');
  }

  const signed = `${header}.${claims}`;
  const signature = sign('RSA-SHA256', Buffer.from(signed), key);

  return `${signed}.${signature.toString('base64url')}`;
}

function encodeSegment(value: Readonly<Record<string, unknown>>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}
