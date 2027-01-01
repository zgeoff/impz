import type { GithubAppConfig, GrantScope } from '@impz/api';
import { readAnswer } from '../read-answer';
import type { AnswerTarget } from '../read-answer';
import { buildAppHeaders } from './build-app-headers';
import type { MintFailure, MintedToken } from './installation-tokens';
import { buildFailure, parseMintAnswer } from './parse-mint-answer';
import { readOwnerInstallation } from './read-owner-installation';

// The ID of the App's installation on the scope's owner, as the last lookup found it
export interface InstallationIdCache {
  readonly read: () => string | undefined;
  readonly write: (id: string) => void;
  readonly drop: () => void;
}

interface MintRequest {
  readonly githubApp: Readonly<GithubAppConfig>;
  readonly privateKey: string;
  readonly scope: Readonly<GrantScope>;
  readonly installationIds: InstallationIdCache;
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
  target: Readonly<AnswerTarget>,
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

  const headers = buildAppHeaders(request.privateKey, config.clientID, nowMs);

  if (!(headers instanceof Headers)) {
    return headers;
  }

  const cached = request.installationIds.read();

  const found =
    cached === undefined
      ? await readOwnerInstallation(target, headers, request.scope.owner)
      : { kind: 'found' as const, id: cached };

  if (found.kind === 'failed') {
    return found;
  }

  request.installationIds.write(found.id);

  const body = buildMintBody(config.permissions, request.scope);

  if (body !== undefined) {
    headers.set('content-type', 'application/json');
  }

  const url = new URL(
    `https://api.github.com/app/installations/${encodeURIComponent(found.id)}/access_tokens`,
  );

  const answer = await readAnswer(target, { method: 'POST', url, headers, body });

  if ('error' in answer) {
    return buildFailure(null, 'GitHub gave no answer', `no answer from GitHub: ${answer.error}`);
  }

  // the installation may be gone, or the App's key no longer reaches it, so the next mint looks
  // the owner up again
  if (answer.status === 404 || answer.status === 401) {
    request.installationIds.drop();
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
