import { readAnswer } from '../read-answer';
import type { AnswerTarget } from '../read-answer';
import type { InstallationAnswer } from './parse-installation-answer';
import { parseInstallationAnswer } from './parse-installation-answer';
import { buildFailure } from './parse-mint-answer';

// A login may be a user's or an organization's, each with its own lookup, so a 404 asks the next:
// https://docs.github.com/en/rest/apps/apps?apiVersion=2022-11-28#get-a-user-installation-for-the-authenticated-app
// https://docs.github.com/en/rest/apps/apps?apiVersion=2022-11-28#get-an-organization-installation-for-the-authenticated-app
const LOOKUPS = ['users', 'orgs'] as const;

export async function readOwnerInstallation(
  target: Readonly<AnswerTarget>,
  headers: Headers,
  owner: string,
): Promise<Exclude<InstallationAnswer, { readonly kind: 'missing' }>> {
  for (const kind of LOOKUPS) {
    const url = new URL(`https://api.github.com/${kind}/${encodeURIComponent(owner)}/installation`);

    const answer = await readAnswer(target, { method: 'GET', url, headers });

    if ('error' in answer) {
      return buildFailure(null, 'GitHub gave no answer', `no answer from GitHub: ${answer.error}`);
    }

    const found = parseInstallationAnswer(answer.status, answer.text, owner);

    if (found.kind !== 'missing') {
      return found;
    }
  }

  return buildFailure(
    404,
    `the GitHub App is not installed on ${owner}; install it there or grant a repo it covers`,
    'the GitHub App is not installed on the grant’s owner',
  );
}
