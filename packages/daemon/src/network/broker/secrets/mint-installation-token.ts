import type { GithubAppConfig, GrantScope } from '@impz/api';
import type { MintFailure, MintedToken } from './installation-tokens';
import { buildFailure, parseMintAnswer } from './parse-mint-answer';
import { postForAnswer } from './post-for-answer';
import type { PostTarget } from './post-for-answer';
import { signAppJwt } from './sign-app-jwt';

interface MintRequest {
  readonly githubApp: Readonly<GithubAppConfig>;
  readonly privateKey: string;
  readonly scope: Readonly<GrantScope>;
}

// GitHub reads an empty `repositories` list as the whole installation and an empty `permissions`
// object as every permission, so a field with nothing to say is left out.
/* @internal */
export function buildMintBody(
  permissions: GithubAppConfig['permissions'],
  scope: Readonly<GrantScope>,
): string | undefined {
  const fields = {
    ...(permissions !== undefined && Object.keys(permissions).length > 0 && { permissions }),
    ...(scope.repositories !== 'all' &&
      scope.repositories.length > 0 && { repositories: scope.repositories.toSorted() }),
  };

  return Object.keys(fields).length === 0 ? undefined : JSON.stringify(fields);
}

export async function mintInstallationToken(
  target: Readonly<PostTarget>,
  nowMs: number,
  request: Readonly<MintRequest>,
): Promise<MintedToken | MintFailure> {
  const config = request.githubApp;

  if (isEmptySelection(config.permissions, request.scope)) {
    return buildFailure(
      null,
      'impd would ask GitHub for an empty list, which GitHub reads as everything',
      'an empty permission set or repository list',
    );
  }

  let jwt: string;

  try {
    jwt = signAppJwt(request.privateKey, config.clientId, nowMs);
  } catch {
    return buildFailure(
      null,
      'impd could not sign with the private key',
      'could not sign with the private key',
    );
  }

  const headers = new Headers({
    authorization: `Bearer ${jwt}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  });

  const body = buildMintBody(config.permissions, request.scope);

  if (body !== undefined) {
    headers.set('content-type', 'application/json');
  }

  const url = new URL(
    `https://api.github.com/app/installations/${config.installationId}/access_tokens`,
  );

  const answer = await postForAnswer(target, url, headers, body);

  if ('error' in answer) {
    return buildFailure(null, 'GitHub gave no answer', `no answer from GitHub: ${answer.error}`);
  }

  return parseMintAnswer(
    answer.status,
    answer.text,
    { permissions: config.permissions, scope: request.scope },
    nowMs,
  );
}

// GitHub reads an empty `repositories` list as the whole installation and an empty `permissions`
// object as every permission, so impd refuses to ask with one.
function isEmptySelection(
  permissions: GithubAppConfig['permissions'],
  scope: Readonly<GrantScope>,
): boolean {
  const hasNoPermissions = permissions !== undefined && Object.keys(permissions).length === 0;

  return hasNoPermissions || (scope.repositories !== 'all' && scope.repositories.length === 0);
}
