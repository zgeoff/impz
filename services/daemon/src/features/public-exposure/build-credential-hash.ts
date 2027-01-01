import { createHash } from 'node:crypto';

// a fast hash suits it because impd draws the credential at random
export function buildCredentialHash(credential: string): string {
  return createHash('sha256').update(credential).digest('base64url');
}
