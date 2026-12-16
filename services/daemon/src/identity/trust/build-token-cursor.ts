// A cursor over the text of a structured field, for the few shapes that HTTP Message Signatures and
// Content-Digest use. Each reader returns null and leaves the cursor where it was when the text
// at the cursor is not what it reads.

export interface TokenCursor {
  readonly take: (literal: string) => boolean;
  readonly readString: () => string | null;
  readonly readInteger: () => number | null;
  readonly readKey: () => string | null;
  readonly readBytes: () => Uint8Array | null;
  readonly isAtEnd: () => boolean;
}

const KEY = /^[a-z*][a-z0-9_\-.*]*/u;
const INTEGER = /^-?\d{1,15}/u;
const BYTES = /^:(?<base64>[A-Za-z0-9+/]*={0,2}):/u;

export function buildTokenCursor(text: string): TokenCursor {
  const state = { at: 0 };
  const rest = () => text.slice(state.at);

  const readPattern = (pattern: RegExp): string | null => {
    const found = pattern.exec(rest())?.[0];

    if (found === undefined) {
      return null;
    }

    state.at += found.length;

    return found;
  };

  return {
    take: (literal) => {
      if (!rest().startsWith(literal)) {
        return false;
      }

      state.at += literal.length;

      return true;
    },
    readString: () => {
      if (text[state.at] !== '"') {
        return null;
      }

      let value = '';
      let at = state.at + 1;

      for (;;) {
        const char = text[at];

        if (char === undefined || char < ' ' || char > '~') {
          return null;
        }

        at += 1;

        if (char === '"') {
          state.at = at;

          return value;
        }

        if (char !== '\\') {
          value += char;
          continue;
        }

        const escaped = text[at];

        if (escaped !== '"' && escaped !== '\\') {
          return null;
        }

        value += escaped;
        at += 1;
      }
    },
    readInteger: () => {
      const found = readPattern(INTEGER);

      return found === null ? null : Number(found);
    },
    readKey: () => readPattern(KEY),
    readBytes: () => {
      const found = BYTES.exec(rest());

      if (found === null) {
        return null;
      }

      state.at += found[0].length;

      return new Uint8Array(Buffer.from(found.groups?.['base64'] ?? '', 'base64'));
    },
    isAtEnd: () => state.at === text.length,
  };
}
