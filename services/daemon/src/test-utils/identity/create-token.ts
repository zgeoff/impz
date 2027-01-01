import { requireAnswer } from '../../impd/require-answer';
import type { TokenStore } from '../../services/access/auth/token-store';

// Creates a token that the test starts with, and throws when the store refuses it.
export async function createToken(
  tokens: Pick<TokenStore, 'create'>,
  ...args: Parameters<TokenStore['create']>
) {
  const made = await tokens.create(...args);

  return requireAnswer(made);
}
