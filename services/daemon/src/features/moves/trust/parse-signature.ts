import { buildTokenCursor } from './build-token-cursor';

// Reads a Signature field that holds exactly one member, named `label`, whose value is a byte
// sequence. A field of any other shape reads as null.
export function parseSignature(header: string, label: string): Uint8Array | null {
  const prefix = `${label}=`;
  const text = header.trim();

  if (!text.startsWith(prefix)) {
    return null;
  }

  const cursor = buildTokenCursor(text.slice(prefix.length));
  const bytes = cursor.readBytes();

  return bytes !== null && cursor.isAtEnd() ? bytes : null;
}
