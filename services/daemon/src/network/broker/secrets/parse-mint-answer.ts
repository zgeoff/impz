import type { GithubAppConfig, GrantScope } from '@impz/api';
import * as z from 'zod';
import type { MintFailure, MintedToken } from './installation-tokens';
import { isHeaderSafeToken } from './parse-oauth-state';

const RepositorySchema = z.object({ name: z.string(), id: z.number().optional() });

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

function buildStatusFailure(status: number, text: string): MintFailure {
  const parsed = ErrorSchema.safeParse(parseJson(text));
  const given = parsed.success ? parsed.data.message.slice(0, MAX_MESSAGE) : '';
  const error = `HTTP ${String(status)} from GitHub`;
  const message = given === '' ? error : given;

  return buildFailure(status, message, error);
}

function parseJson(text: string): unknown {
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

function isRepositoryListEqual(
  scope: Readonly<GrantScope>,
  actual: readonly { readonly name: string }[] | undefined,
): boolean {
  if (scope.repositories === 'all') {
    return true;
  }

  const wanted = scope.repositories.map((name) => name.toLowerCase()).toSorted();
  const given = (actual ?? []).map((repo) => repo.name.toLowerCase()).toSorted();

  return wanted.length === given.length && wanted.every((name, index) => name === given[index]);
}

// The repos of a scope with a list, with the ID of each; null when the answer lacks one, and
// undefined for a scope of every repo
function collectRepositories(
  scope: Readonly<GrantScope>,
  actual: readonly { readonly name: string; readonly id?: number | undefined }[] | undefined,
): { readonly name: string; readonly id: number }[] | null | undefined {
  if (scope.repositories === 'all') {
    return undefined;
  }

  const repositories: { readonly name: string; readonly id: number }[] = [];

  for (const repo of actual ?? []) {
    if (repo.id === undefined) {
      return null;
    }

    repositories.push({ name: repo.name, id: repo.id });
  }

  return repositories;
}
