import type { GithubAppConfig, GrantScope } from '@impz/api';
import * as z from 'zod';
import { isHeaderSafeToken } from '../oauth/parse-oauth-state';
import type { MintFailure, MintedToken } from './installation-tokens';

// `full_name` is the owner and the name, such as octo-org/widgets
const RepositorySchema = z.object({
  full_name: z.string().optional(),
  id: z.number().optional(),
});

const AnswerSchema = z.object({
  token: z.string(),
  expires_at: z.string(),
  permissions: z.record(z.string(), z.string()).optional(),
  repositories: z.array(RepositorySchema).optional(),
});

interface MintExpectation {
  readonly permissions: GithubAppConfig['permissions'];
  readonly scope: Readonly<GrantScope>;
}

export function parseMintAnswer(
  status: number,
  text: string,
  expected: Readonly<MintExpectation>,
  at: number,
): MintedToken | MintFailure {
  if (status < 200 || status >= 300) {
    return buildStatusFailure(status, text);
  }

  const parsed = AnswerSchema.safeParse(parseJson(text));
  const expiresAt = parsed.success ? Date.parse(parsed.data.expires_at) : Number.NaN;

  if (
    !parsed.success ||
    !isHeaderSafeToken(parsed.data.token) ||
    Number.isNaN(expiresAt) ||
    expiresAt <= at
  ) {
    return buildFailure(
      null,
      'GitHub’s answer held no usable token',
      'invalid response from GitHub',
    );
  }

  if (!isPermissionSetEqual(expected.permissions, parsed.data.permissions)) {
    return buildFailure(
      null,
      'GitHub’s token has other permissions than the secret’s',
      'permissions in the answer differ from the secret’s',
    );
  }

  if (!isRepositoryListEqual(expected.scope, parsed.data.repositories)) {
    return buildFailure(
      null,
      'GitHub’s token covers other repos than the grant’s',
      'repositories in the answer differ from the grant’s',
    );
  }

  const repositories = collectRepositories(expected.scope, parsed.data.repositories);

  if (repositories === null) {
    return buildFailure(
      null,
      'GitHub’s answer gave no ID for a repo',
      'repositories in the answer have no ID',
    );
  }

  return {
    kind: 'token',
    value: parsed.data.token,
    expiresAt,
    ...(repositories !== undefined && { repositories }),
  };
}

export function buildFailure(status: number | null, message: string, error: string): MintFailure {
  return { kind: 'failed', status, message, error };
}

const ErrorSchema = z.object({ message: z.string() });
const MAX_MESSAGE = 500;

export function buildStatusFailure(status: number, text: string): MintFailure {
  const parsed = ErrorSchema.safeParse(parseJson(text));
  const given = parsed.success ? parsed.data.message.slice(0, MAX_MESSAGE) : '';
  const error = `HTTP ${String(status)} from GitHub`;
  const message = given === '' ? error : given;

  return buildFailure(status, message, error);
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// GitHub adds read access to metadata to every installation token, whatever the request asked for
const IMPLIED_PERMISSION = 'metadata';

function isPermissionSetEqual(
  expected: Readonly<Record<string, string>> | undefined,
  actual: Readonly<Record<string, string>> | undefined,
): boolean {
  if (expected === undefined) {
    return true;
  }

  const given = Object.entries(actual ?? {}).filter(
    ([name, level]) => !(name === IMPLIED_PERMISSION && level === 'read' && !(name in expected)),
  );

  const wanted = Object.entries(expected);

  return (
    given.length === wanted.length && wanted.every(([name, level]) => actual?.[name] === level)
  );
}

// GitHub reads a bare name inside the installation's account, so a token's repos are checked by
// owner and name, without case. For every repo, a cached installation that has since moved to
// another login lists repos under that login.
function isRepositoryListEqual(
  scope: Readonly<GrantScope>,
  actual: readonly { readonly full_name?: string | undefined }[] | undefined,
): boolean {
  if (scope.repositories === 'all') {
    const prefix = `${scope.owner}/`.toLowerCase();

    return (actual ?? []).every((repo) => (repo.full_name ?? '').toLowerCase().startsWith(prefix));
  }

  const wanted = scope.repositories.map((name) => buildFullName(scope.owner, name)).toSorted();
  const given = (actual ?? []).map((repo) => repo.full_name?.toLowerCase() ?? '').toSorted();

  return wanted.length === given.length && wanted.every((name, index) => name === given[index]);
}

// A repo's owner and name in lower case, as a pin and a comparison hold it
function buildFullName(owner: string, name: string): string {
  return `${owner}/${name}`.toLowerCase();
}

// The repos of a scope with a list, with the ID of each; null when the answer lacks one, and
// undefined for a scope of every repo
function collectRepositories(
  scope: Readonly<GrantScope>,
  actual:
    | readonly { readonly full_name?: string | undefined; readonly id?: number | undefined }[]
    | undefined,
): { readonly fullName: string; readonly id: number }[] | null | undefined {
  if (scope.repositories === 'all') {
    return undefined;
  }

  const repositories: { readonly fullName: string; readonly id: number }[] = [];

  for (const repo of actual ?? []) {
    if (repo.id === undefined || repo.full_name === undefined) {
      return null;
    }

    repositories.push({ fullName: repo.full_name, id: repo.id });
  }

  return repositories;
}
