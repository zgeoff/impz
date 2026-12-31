import { expect, test } from 'bun:test';
import { buildCredentialHash } from './build-credential-hash';

test('it keeps the sha256 of the credential, not the credential', () => {
  // the sha256 of the credential in base64url, as `openssl dgst -sha256` gives it
  expect(buildCredentialHash('a:password:with:colons')).toBe(
    'Kxv9fUjDPFSK2V8fCksiazKmCViVet1wbpXvRf0AkUc',
  );
});
