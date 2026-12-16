import { expect, test } from 'bun:test';
import { buildKeyFingerprint } from './build-key-fingerprint';

test('it builds the fingerprint that ssh-keygen prints for a key', () => {
  const key =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTUFcJFCJD3elPSR+vBHALqhQFUFrF/fAV+i/gkHAT5 relay@example';

  expect(buildKeyFingerprint(key)).toBe('SHA256:u38hoyIR5f+Qm2+NOgXUdr5Ov2gsNCHmrugiUAr0k0M');
});

test.each([
  ['an empty line', ''],
  ['a line with no key data', 'ssh-ed25519'],
  ['a line with a type that is no key type', 'rsa-key AAAAC3NzaC1lZDI1NTE5'],
  ['key data that is not base64', 'ssh-ed25519 not*base64'],
])('it returns null for %s', (_title, line) => {
  expect(buildKeyFingerprint(line)).toBeNull();
});
