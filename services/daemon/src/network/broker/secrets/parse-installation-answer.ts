import * as z from 'zod';
import type { MintFailure } from './installation-tokens';
import { buildFailure, buildStatusFailure, parseJson } from './parse-mint-answer';

const InstallationSchema = z.object({
  id: z.number().int().positive(),
  account: z.object({ login: z.string() }),
});

export type InstallationAnswer =
  | { readonly kind: 'found'; readonly id: string }

  // GitHub knows no installation of the App on the account at this endpoint
  | { readonly kind: 'missing' }
  | MintFailure;

// GitHub's answer to a lookup of the App's installation on one account. An installation of another
// account never mints a token for this one.
export function parseInstallationAnswer(
  status: number,
  text: string,
  owner: string,
): InstallationAnswer {
  if (status === 404) {
    return { kind: 'missing' };
  }

  if (status < 200 || status >= 300) {
    return buildStatusFailure(status, text);
  }

  const parsed = InstallationSchema.safeParse(parseJson(text));

  if (!parsed.success) {
    return buildFailure(
      null,
      'GitHub’s answer held no usable installation',
      'invalid installation answer from GitHub',
    );
  }

  if (parsed.data.account.login.toLowerCase() !== owner.toLowerCase()) {
    return buildFailure(
      null,
      `GitHub answered the installation of another account than ${owner}`,
      'the installation in the answer belongs to another account',
    );
  }

  return { kind: 'found', id: String(parsed.data.id) };
}
