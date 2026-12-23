import type { FakeGitHub } from '@zgeoff/testing/github';
import { updateMintAnswers } from './update-mint-answers';

// From now on, each installation token names the repo of this full name by another ID, as when a
// repo is renamed and its old name goes to another repo
export function updateMintedRepoID(
  github: Pick<FakeGitHub, 'intercept'>,
  fullName: string,
  id: number,
): void {
  updateMintAnswers(github, (answer) => ({
    repositories: answer.repositories?.map((repo) =>
      repo.full_name === fullName ? { ...repo, id } : repo,
    ),
  }));
}
