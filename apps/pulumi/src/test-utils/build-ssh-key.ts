// An ed25519 public key line whose key bytes all equal the index, so each index makes a different
// key. The bytes are no key pair, which is enough for impd to store and fingerprint a line.
export function buildSSHKey(index: number): string {
  const type = Buffer.from('ssh-ed25519');
  const length = Buffer.alloc(4);
  const keyLength = Buffer.alloc(4);

  length.writeUInt32BE(type.length);
  keyLength.writeUInt32BE(32);

  const blob = Buffer.concat([length, type, keyLength, Buffer.alloc(32, index)]);

  return `ssh-ed25519 ${blob.toString('base64')} key-${String(index)}@example`;
}
