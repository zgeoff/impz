import { buildTokenCursor } from './build-token-cursor';

// Reads a Content-Digest field into its digests by algorithm. A field with a member that is not a
// byte sequence, or one that names an algorithm twice, reads as null.
export function parseContentDigest(header: string): ReadonlyMap<string, Uint8Array> | null {
  const members = new Map<string, Uint8Array>();

  for (const member of header.split(',')) {
    const [name, ...rest] = member.trim().split('=');
    const cursor = buildTokenCursor(rest.join('='));
    const bytes = cursor.readBytes();

    if (name === undefined || !/^[a-z][a-z0-9-]*$/u.test(name) || bytes === null) {
      return null;
    }

    if (!cursor.isAtEnd() || members.has(name)) {
      return null;
    }

    members.set(name, bytes);
  }

  return members;
}
