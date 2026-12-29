import { utils } from 'ssh2';

// ssh2's generator drops a leading zero byte of the public key (1 key in
// 256), and that key does not parse, so such a key is made again.
const MAX_KEY_ATTEMPTS = 16;

interface KeyPair {
  readonly private: string;
  readonly public: string;
}

export function generateEd25519Key(
  generate: () => KeyPair = () => utils.generateKeyPairSync('ed25519'),
): KeyPair {
  for (let attempt = 0; attempt < MAX_KEY_ATTEMPTS; attempt += 1) {
    const pair = generate();

    if (!(utils.parseKey(pair.private) instanceof Error)) {
      return pair;
    }
  }

  throw new Error(`no readable ed25519 key in ${String(MAX_KEY_ATTEMPTS)} attempts`);
}
