import { hashSecret } from '../../platform/secrets/hash-secret';

export function buildCredentialHash(credential: string): string {
  return hashSecret(credential).toString('base64url');
}
