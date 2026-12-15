import type { GrantNotCopied } from '@impz/api';

export const FORK_SKIP_CAUSES: Readonly<Record<GrantNotCopied['reason'], string>> = {
  'not-grantable': 'the caller may not grant it',
  clash: 'it has another credential for that host',
  'no-secret': 'the secret is gone',
};

export const FORK_TOKEN_GONE =
  "the token behind this fork was removed, so it got none of the source's grants";

export const FORK_COPY_FAILED =
  "the source's grants could not be copied, so the fork has none; impd's log has the cause";
