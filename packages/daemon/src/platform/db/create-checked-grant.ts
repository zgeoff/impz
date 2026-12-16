import { randomBytes } from 'node:crypto';
import type {
  BrokerRule,
  GithubAppConfig,
  Grant,
  GrantFilter,
  GrantScope,
  OAuthConfig,
  SecretKind,
} from '@impz/api';
import type { Selectable } from 'kysely';
import { requireAllowed } from '../principal/require-allowed';
import type { DB } from './db';
import { formatBindingColumns } from './format-binding-columns';
import { readTokenGrantable } from './list-token-records';
import type { ImpDatabase, ImpQueries } from './open-database';
import {
  parseEnv,
  parseFilter,
  parseGithubApp,
  parseKind,
  parseRules,
  parseScope,
  parseSecretColumns,
} from './parse-secret-columns';
import { pickScopeForGrant } from './pick-scope-for-grant';
import type { GrantBinding, ScopeRefusal } from './pick-scope-for-grant';
import { requireGrantAllowed } from './require-grant-allowed';
import type { LiveCheck, LiveGuard, RepoPin } from './types';
import { writeGrant } from './write-grant';

export type SecretRow = Selectable<DB['secrets']>;

export interface NewSecret {
  readonly name: string;
  readonly kind: SecretKind;
  readonly rules: readonly BrokerRule[];
  readonly env?: readonly string[] | undefined;

  readonly oauth?: OAuthConfig | null | undefined;
  readonly githubApp?: GithubAppConfig | null | undefined;

  // written before the row, so a row never names a file that is not there
  readonly valueFile: string;
}

export interface GrantedRule {
  readonly secretName: string;
  readonly kind: SecretKind;
  readonly rule: BrokerRule;
  readonly env: readonly string[];
  readonly valueFile: string;
  readonly generation: string;
  readonly githubApp: GithubAppConfig | null;

  readonly filter: GrantFilter | null;
  readonly scope: GrantScope | null;
}

export interface GrantClash {
  readonly secretName: string;
  readonly host: string;
}

export interface GrantAuthority {
  readonly tokenId: string;

  // the generation of the secret the token's list names; null for a token that needs no listing
  readonly generation: string | null;
}

export interface GrantOptions {
  // null clears the grant's filter; left out keeps it
  readonly filter?: GrantFilter | null | undefined;

  // refuses the grant when the secret's generation differs
  readonly generation?: string | undefined;

  // the repos a github-app grant covers; granting again replaces them
  readonly scope?: GrantScope | undefined;

  // refuses a scoped grant when the secret's client ID, installation ID or permission set differs
  readonly binding?: Readonly<GrantBinding> | undefined;

  // the repo IDs a restored grant had seen under that binding
  readonly repoPins?: readonly RepoPin[] | null | undefined;

  // a restore of a grant from before scopes: a github-app secret then gets every repo
  readonly isUnscopedRestore?: boolean | undefined;

  // reads the caller's credential in the grant's transaction
  readonly guard?: LiveGuard | undefined;
}

export type GrantOutcome =
  | { readonly kind: 'granted' }
  | { readonly kind: 'no-secret' }
  | { readonly kind: 'no-token' }
  | { readonly kind: 'not-grantable' }
  | { readonly kind: 'generation-changed' }
  | ScopeRefusal
  | { readonly kind: 'clash'; readonly clash: GrantClash };

export type RevokeOutcome =
  | { readonly kind: 'revoked' }
  | { readonly kind: 'no-grant' }
  | { readonly kind: 'no-token' }
  | { readonly kind: 'not-grantable' };

export type ReplaceOutcome =
  | {
      readonly kind: 'saved';
      readonly secret: SecretRecord;
      readonly oldValueFile: string | null;
      readonly droppedGrants: number;
    }
  | { readonly kind: 'binding-changed' };

export async function createSecret(
  db: ImpQueries,
  secret: Readonly<NewSecret>,
  now: number,
): Promise<SecretRecord | null> {
  const row = await db
    .insertInto('secrets')
    .values({
      name: secret.name,
      kind: secret.kind,
      rules: JSON.stringify(secret.rules),
      env: JSON.stringify(secret.env ?? []),
      ...formatBindingColumns(secret),
      generation: createGeneration(),
      value_file: secret.valueFile,
      created_at: now,
    })
    .onConflict((conflict) => conflict.column('name').doNothing())
    .returningAll()
    .executeTakeFirst();

  return row === undefined ? null : toSecretRecord(row);
}

export function listSecretRows(db: ImpDatabase): Promise<SecretRow[]> {
  return db.selectFrom('secrets').selectAll().orderBy('name').execute();
}

export function upsertSecret(
  db: ImpDatabase,
  secret: Readonly<NewSecret>,
  rebind: boolean,
  check?: LiveCheck,
): Promise<ReplaceOutcome> {
  return db.transaction().execute(async (trx) => {
    await check?.(trx);

    const existing = await readSecret(trx, secret.name);

    if (existing === undefined) {
      const made = await createSecret(trx, secret, db.log.now());

      if (made === null) {
        throw new Error(`secret ${secret.name} was not saved`);
      }

      return { kind: 'saved', secret: made, oldValueFile: null, droppedGrants: 0 };
    }

    const isRotation = isSameBinding(existing, secret);

    if (!isRotation && !rebind) {
      return { kind: 'binding-changed' };
    }

    const dropped = isRotation
      ? null
      : await trx.deleteFrom('grants').where('secret_name', '=', secret.name).executeTakeFirst();

    const row = await trx
      .updateTable('secrets')
      .set({
        kind: secret.kind,
        rules: JSON.stringify(secret.rules),
        env: JSON.stringify(secret.env ?? []),
        ...formatBindingColumns(secret),
        value_file: secret.valueFile,
        ...(!isRotation && { generation: createGeneration() }),
      })
      .where('name', '=', secret.name)
      .returningAll()
      .executeTakeFirstOrThrow();

    await createFileRemoval(trx, existing.valueFile, db.log.now());

    return {
      kind: 'saved',
      secret: toSecretRecord(row),
      oldValueFile: existing.valueFile,
      droppedGrants: Number(dropped?.numDeletedRows ?? 0n),
    };
  });
}

export async function readSecret(db: ImpQueries, name: string): Promise<SecretRecord | undefined> {
  const row = await db
    .selectFrom('secrets')
    .selectAll()
    .where('name', '=', name)
    .executeTakeFirst();

  return row === undefined ? undefined : toSecretRecord(row);
}

// Reads only the generation column, so a row whose other columns are malformed still answers.
export async function readSecretGeneration(
  db: ImpQueries,
  name: string,
): Promise<string | undefined> {
  const row = await db
    .selectFrom('secrets')
    .select('generation')
    .where('name', '=', name)
    .executeTakeFirst();

  return row?.generation;
}

interface GrantedImp {
  readonly id: string;
  readonly name: string;
}

export async function listSecrets(
  db: ImpDatabase,
): Promise<{ readonly secret: SecretRecord; readonly imps: readonly GrantedImp[] }[]> {
  const rows = await db.selectFrom('secrets').selectAll().orderBy('name').execute();

  const grants = await useLiveGrants(db)
    .innerJoin('imps', 'imps.id', 'grants.imp_id')
    .select(['grants.secret_name', 'imps.id', 'imps.name'])
    .orderBy('imps.name')
    .execute();

  return rows.map((row) => ({
    secret: toSecretRecord(row),
    imps: grants
      .filter((grant) => grant.secret_name === row.name)
      .map((grant) => ({ id: grant.id, name: grant.name })),
  }));
}

export function removeSecret(
  db: ImpDatabase,
  name: string,
  guard?: LiveGuard,
): Promise<string | null> {
  return db.transaction().execute(async (trx) => {
    const live = await guard?.(trx);

    requireAllowed(live, 'manage', { on: 'host' });

    const row = await trx
      .deleteFrom('secrets')
      .where('name', '=', name)
      .returning('value_file')
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    await createFileRemoval(trx, row.value_file, db.log.now());

    return row.value_file;
  });
}

export async function listFileRemovals(db: ImpDatabase): Promise<string[]> {
  const rows = await db.selectFrom('secret_file_removals').select('value_file').execute();

  return rows.map((row) => row.value_file);
}

export async function removeFileRemoval(db: ImpDatabase, valueFile: string): Promise<void> {
  await db.deleteFrom('secret_file_removals').where('value_file', '=', valueFile).execute();
}

interface WrittenGrant {
  readonly generation: string;
  readonly scope: GrantScope | null;
}

export interface CreateCheckedGrantOptions {
  readonly impId: string;
  readonly secretName: string;
  readonly authority: Readonly<GrantAuthority> | null;

  // null clears the grant's filter; undefined keeps it
  readonly filter?: GrantFilter | null | undefined;

  // refuses the grant when the secret's generation differs
  readonly generation?: string | undefined;

  // required for a github-app secret and refused for every other kind
  readonly scope?: GrantScope | undefined;

  // refuses a scoped grant when the secret's client ID, installation ID or permission set differs
  readonly binding?: Readonly<GrantBinding> | undefined;

  // the repo IDs a restored grant had seen under that binding
  readonly repoPins?: readonly RepoPin[] | null | undefined;

  // a restore of a grant from before scopes: a github-app secret then gets every repo
  readonly isUnscopedRestore?: boolean | undefined;

  // runs first in the transaction; a throw rolls it back
  readonly guard?: LiveGuard | undefined;

  // runs after the write and before the commit, so nothing reads the grant before it returns
  readonly onGranted?: ((written: Readonly<WrittenGrant>) => void) | undefined;
}

export function createCheckedGrant(
  db: ImpDatabase,
  options: CreateCheckedGrantOptions,
): Promise<GrantOutcome> {
  const impId = options.impId;

  return db.transaction().execute(async (trx) => {
    const live = await options.guard?.(trx);
    const secret = await readSecret(trx, options.secretName);
    const refusal = await checkAuthority(trx, options.authority, secret);

    if (refusal !== null) {
      return { kind: refusal };
    }

    await requireGrantAllowed(trx, live, impId, {
      name: options.secretName,
      generation: secret?.generation ?? null,
    });

    if (options.generation !== undefined && options.generation !== secret?.generation) {
      return { kind: 'generation-changed' };
    }

    if (secret === undefined) {
      return { kind: 'no-secret' };
    }

    const picked = pickScopeForGrant(secret, options);

    if (picked.kind !== 'picked') {
      return picked;
    }

    const clash = await readClash(trx, impId, secret.name, secret.rules);

    if (clash !== null) {
      return { kind: 'clash', clash };
    }

    await writeGrant(trx, impId, secret, {
      filter: options.filter,
      scope: picked.scope,
      repoPins: options.repoPins,
    });

    options.onGranted?.({ generation: secret.generation, scope: picked.scope });

    return { kind: 'granted' };
  });
}

/* @internal */
export async function createFileRemoval(
  db: ImpQueries,
  valueFile: string,
  now: number,
): Promise<void> {
  await db
    .insertInto('secret_file_removals')
    .values({ value_file: valueFile, created_at: now })
    .onConflict((conflict) => conflict.column('value_file').doNothing())
    .execute();
}

interface RemoveCheckedGrantOptions {
  readonly authority: Readonly<GrantAuthority> | null;
  readonly guard?: LiveGuard;

  // runs after the delete and before the commit, so nothing reads the grant's absence before it
  readonly onRevoked?: () => void;
}

export function removeCheckedGrant(
  db: ImpDatabase,
  impId: string,
  secretName: string,
  options: RemoveCheckedGrantOptions,
): Promise<RevokeOutcome> {
  return db.transaction().execute(async (trx) => {
    const live = await options.guard?.(trx);
    const secret = await readSecret(trx, secretName);
    const refusal = await checkAuthority(trx, options.authority, secret);

    if (refusal !== null) {
      return { kind: refusal };
    }

    await requireGrantAllowed(trx, live, impId, {
      name: secretName,
      generation: secret?.generation ?? null,
    });

    const result = await trx
      .deleteFrom('grants')
      .where('imp_id', '=', impId)
      .where('secret_name', '=', secretName)
      .executeTakeFirst();

    if (result.numDeletedRows === 0n) {
      return { kind: 'no-grant' };
    }

    options.onRevoked?.();

    return { kind: 'revoked' };
  });
}

export async function listGrantNames(db: ImpQueries, impId: string): Promise<string[]> {
  const rows = await useLiveGrants(db)
    .select('grants.secret_name')
    .where('grants.imp_id', '=', impId)
    .orderBy('grants.secret_name')
    .execute();

  return rows.map((row) => row.secret_name);
}

export async function listGrants(db: ImpQueries, impId: string): Promise<Grant[]> {
  const rows = await useLiveGrants(db)
    .select(['grants.secret_name', 'grants.filter', 'grants.scope'])
    .where('grants.imp_id', '=', impId)
    .orderBy('grants.secret_name')
    .execute();

  return rows.map((row) => ({
    secret: row.secret_name,
    filter: parseFilter(row.filter),
    scope: parseScope(row.scope),
  }));
}

export async function listValueFiles(db: ImpDatabase): Promise<Set<string>> {
  const rows = await db.selectFrom('secrets').select('value_file').execute();

  return new Set(rows.map((row) => row.value_file));
}

export async function listGrantedRules(db: ImpQueries, impId: string): Promise<GrantedRule[]> {
  const rows = await useLiveGrants(db)
    .select([
      'secrets.name',
      'secrets.kind',
      'secrets.rules',
      'secrets.env',
      'secrets.value_file',
      'secrets.generation',
      'secrets.github_app',
      'grants.filter',
      'grants.scope',
    ])
    .where('grants.imp_id', '=', impId)
    .orderBy('secrets.name')
    .execute();

  return rows.flatMap((row) =>
    parseRules(row.rules).map((rule) => ({
      secretName: row.name,
      kind: parseKind(row.kind),
      rule,
      env: parseEnv(row.env),
      valueFile: row.value_file,
      generation: row.generation,
      githubApp: parseGithubApp(row.github_app),
      filter: parseFilter(row.filter),
      scope: parseScope(row.scope),
    })),
  );
}

// A host has one credential per imp: two would leave the header ambiguous.
export async function readClash(
  db: ImpQueries,
  impId: string,
  secretName: string,
  rules: readonly BrokerRule[],
): Promise<GrantClash | null> {
  const granted = await listGrantedRules(db, impId);

  const clash = granted.find(
    (other) =>
      other.secretName !== secretName && rules.some((rule) => rule.host === other.rule.host),
  );

  return clash === undefined ? null : { secretName: clash.secretName, host: clash.rule.host };
}

function useLiveGrants(db: ImpQueries) {
  return db
    .selectFrom('grants')
    .innerJoin('secrets', (join) =>
      join
        .onRef('secrets.name', '=', 'grants.secret_name')
        .onRef('secrets.generation', '=', 'grants.secret_generation'),
    );
}

export interface SecretRecord {
  readonly name: string;
  readonly kind: SecretKind;
  readonly rules: readonly BrokerRule[];
  readonly env: readonly string[];

  readonly oauth: OAuthConfig | null;
  readonly githubApp: GithubAppConfig | null;

  readonly generation: string;

  readonly valueFile: string;
  readonly createdAt: Date;
}

// The token may have been removed, or the secret deleted or rebound, since
// the access check.
async function checkAuthority(
  db: ImpQueries,
  authority: Readonly<GrantAuthority> | null,
  secret: Readonly<SecretRecord> | undefined,
): Promise<'no-token' | 'not-grantable' | null> {
  if (authority === null) {
    return null;
  }

  const grantable = await readTokenGrantable(db, authority.tokenId);

  if (grantable === null) {
    return 'no-token';
  }

  if (authority.generation === null) {
    return null;
  }

  const listed = grantable.some(
    (entry) => entry.name === secret?.name && entry.generation === authority.generation,
  );

  return listed && secret?.generation === authority.generation ? null : 'not-grantable';
}

function createGeneration(): string {
  return randomBytes(16).toString('hex');
}

function isSameBinding(
  left: Readonly<Pick<NewSecret, 'kind' | 'rules' | 'oauth' | 'githubApp'>>,
  right: Readonly<Pick<NewSecret, 'kind' | 'rules' | 'oauth' | 'githubApp'>>,
): boolean {
  return (
    left.kind === right.kind &&
    toBindingKey(left.rules) === toBindingKey(right.rules) &&
    JSON.stringify(formatBindingColumns(left)) === JSON.stringify(formatBindingColumns(right))
  );
}

function toBindingKey(rules: readonly BrokerRule[]): string {
  const canonical = rules
    .map(
      (rule) =>
        [
          rule.host,
          rule.header.toLowerCase(),
          rule.scheme,
          rule.user ?? null,
          rule.upstream ?? null,
          rule.identity === true,
        ] as const,
    )
    .toSorted((x, y) => `${x[0]}\n${x[1]}`.localeCompare(`${y[0]}\n${y[1]}`));

  return JSON.stringify(canonical);
}

function toSecretRecord(row: Readonly<SecretRow>): SecretRecord {
  return {
    name: row.name,
    ...parseSecretColumns(row),
    generation: row.generation,
    valueFile: row.value_file,
    createdAt: new Date(row.created_at),
  };
}
