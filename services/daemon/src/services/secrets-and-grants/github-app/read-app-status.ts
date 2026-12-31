import type { GithubAppConfig } from '@impz/api';
import { readAnswer } from '../read-answer';
import type { AnswerTarget } from '../read-answer';
import { buildAppHeaders } from './build-app-headers';
import type { AppReady, MintFailure } from './installation-tokens';
import { buildFailure, buildStatusFailure } from './parse-mint-answer';

// GitHub answers its App to a JWT signed with the App's key and naming its client ID, which proves
// both before any installation is known:
// https://docs.github.com/en/rest/apps/apps?apiVersion=2022-11-28#get-the-authenticated-app
export async function readAppStatus(
  target: Readonly<AnswerTarget>,
  nowMs: number,
  githubApp: Readonly<GithubAppConfig>,
  privateKey: string,
): Promise<AppReady | MintFailure> {
  const headers = buildAppHeaders(privateKey, githubApp.clientId, nowMs);

  if (!(headers instanceof Headers)) {
    return headers;
  }

  const answer = await readAnswer(target, {
    method: 'GET',
    url: new URL('https://api.github.com/app'),
    headers,
  });

  if ('error' in answer) {
    return buildFailure(null, 'GitHub gave no answer', `no answer from GitHub: ${answer.error}`);
  }

  return answer.status >= 200 && answer.status < 300
    ? { kind: 'ready' }
    : buildStatusFailure(answer.status, answer.text);
}
