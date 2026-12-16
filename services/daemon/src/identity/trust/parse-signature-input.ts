import { buildTokenCursor } from './build-token-cursor';
import type { CoveredComponent, SignatureInput, SignatureParam } from './types';

// Reads a Signature-Input field that holds exactly one member, named `label`: an inner list of
// covered components, each with at most the `req` flag, then integer and string parameters. A
// field of any other shape reads as null.
export function parseSignatureInput(header: string, label: string): SignatureInput | null {
  const prefix = `${label}=`;
  const text = header.trim();

  if (!text.startsWith(prefix)) {
    return null;
  }

  const value = text.slice(prefix.length);
  const cursor = buildTokenCursor(value);

  if (!cursor.take('(')) {
    return null;
  }

  const components: CoveredComponent[] = [];

  while (!cursor.take(')')) {
    if (components.length > 0 && !cursor.take(' ')) {
      return null;
    }

    const name = cursor.readString();

    if (name === null) {
      return null;
    }

    components.push({ name, isReq: cursor.take(';req') });
  }

  const params: SignatureParam[] = [];

  while (cursor.take(';')) {
    const key = cursor.readKey();

    const parsed =
      key !== null && cursor.take('=') ? (cursor.readString() ?? cursor.readInteger()) : null;

    if (key === null || parsed === null) {
      return null;
    }

    params.push([key, parsed]);
  }

  return cursor.isAtEnd() ? { components, params, text: value } : null;
}
