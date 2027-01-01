import { randomBytes } from 'node:crypto';
import { MAX_SSH_KEYS, isScopedManager } from '@impz/api';
import type { AccessGrant, SshKey, Token } from '@impz/api';
import invariant from 'tiny-invariant';
import type { Principal } from '../../../api/types';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { HostCheck } from '../../../core/write-imp/ask';
import { buildConflictRefusal } from '../build-conflict-refusal';
import { buildNotFoundRefusal } from '../build-not-found-refusal';
import { ROOT_TOKEN_ID } from '../constants';
import { toLegacyGrants } from '../principal/to-legacy-grants';
import {
  listTokenRecords,
  listTokenSshKeyRecords,
  removeTokenRecord,
  removeTokenSshKeyRecord,
  updateTokenRecord,
  writeTokenRecord,
  writeTokenSshKeyRecord,
} from '../storage/list-token-records';
import type { TokenRecord, TokenSshKeyRecord } from '../storage/list-token-records';
import type { AccessTables } from '../storage/types';
import { buildTokenPrincipal } from './build-token-principal';
import { checkGenerations } from './check-generations';
import { readGrantable } from './read-grantable';
import { readStaleGrantable } from './read-stale-grantable';
import { resolveNewTokenAccess } from './resolve-new-token-access';
import type { TokenAccessInput } from './resolve-new-token-access';
import type { CredentialTools, SshPublicKey } from './types';

const ROOT_NAME = 'root';
const SECRET_PREFIX = 'imp_';

interface NewToken extends TokenAccessInput {
  readonly name: string;

  readonly sshKeys?: readonly string[];

  readonly grantable?: readonly string[];

  readonly imageRefPrefix?: string;
}

interface TokenUpdate {
  readonly grantable?: readonly string[];
  readonly imageRefPrefix?: string | null;

  // each secret's generation as the caller last read it
  readonly generations?: Readonly<Record<string, string>>;
}

export interface BoundSshKey {
  readonly key: SshPublicKey;
  readonly keyId: string;
  readonly principal: Principal;
}

interface KeyEntry {
  readonly record: TokenSshKeyRecord;
  readonly key: SshPublicKey;
}

interface RestoredTokens {
  readonly restored: readonly string[];
  readonly skipped: readonly { name: string; reason: string }[];
}

// `by` checks the caller of a write first in its transaction; impd's own writes pass none.
export interface TokenStore {
  // each token without staleGrantable, which needs the secrets' current generations
  readonly list: () => Token[];

  // every token with the names in its grantable whose secret was rebound or deleted since it set
  // them
  readonly readTokens: () => Promise<Token[]>;

  // refuses a grant that none of the caller's own grants covers
  readonly create: (
    token: Readonly<NewToken>,
    caller: Readonly<Pick<Principal, 'grants'>>,
    by?: HostCheck,
  ) => Promise<{ token: Token; secret: string } | Refused>;

  readonly update: (
    name: string,
    change: Readonly<TokenUpdate>,
    by?: HostCheck,
  ) => Promise<{ token: Token; droppedGrants: number } | Refused>;

  readonly remove: (name: string, by?: HostCheck) => Promise<Refused | null>;

  readonly addKey: (name: string, line: string, by?: HostCheck) => Promise<SshKey | Refused>;

  readonly removeKey: (
    name: string,
    fingerprint: string,
    by?: HostCheck,
  ) => Promise<Refused | null>;

  readonly findSshKey: (blob: Buffer) => BoundSshKey | null;

  // the principal that a secret, or a token ID, proves
  readonly authenticate: (secret: string) => Principal | null;

  readonly findById: (id: string) => Principal | null;

  readonly createRestored: (
    tokens: readonly TokenRecord[],
    keys: readonly TokenSshKeyRecord[],
  ) => Promise<RestoredTokens>;
}

interface TokenStoreDeps {
  readonly storage: AccessTables;
  readonly tools: CredentialTools;
  readonly rootToken: string;
  readonly now: () => number;
  readonly hostId: string;

  readonly onRemove: (id: string) => void;
  readonly onNarrow?: (id: string) => void;

  // ends each grant the removed token approved
  readonly removeGrants: (tokenID: string) => Promise<void>;

  readonly isFileKey: (blob: Buffer) => boolean;
}

export async function loadTokenStore(deps: Readonly<TokenStoreDeps>): Promise<TokenStore> {
  const storage = deps.storage;
  const tools = deps.tools;

  const byId = new Map<string, TokenRecord>();
  const keysByFingerprint = new Map<string, KeyEntry>();

  for (const record of await listTokenRecords(storage)) {
    byId.set(record.id, record);
  }

  for (const record of await listTokenSshKeyRecords(storage)) {
    const key = tools.parsePublicKey(record.publicKey);

    if (typeof key !== 'string') {
      keysByFingerprint.set(record.fingerprint, {
        record,
        key: { ...key, comment: record.comment },
      });
    }
  }

  const rootHash = tools.hashSecret(deps.rootToken);

  const rootPrincipal = buildTokenPrincipal(
    {
      id: ROOT_TOKEN_ID,
      name: ROOT_NAME,
      scope: 'manage',
      imps: null,
      grantable: [],
      imageRefPrefix: null,
    },
    deps.hostId,
  );

  const findByName = (name: string): TokenRecord | null =>
    [...byId.values()].find((record) => record.name === name) ?? null;

  const listKeys = (tokenId: string): KeyEntry[] =>
    [...keysByFingerprint.values()].filter((entry) => entry.record.tokenId === tokenId);

  // a key added to the file after it was bound: unbinding it would hand it
  // every imp, so the line goes first
  const checkNotInFile = (entries: readonly KeyEntry[]): Refused | null => {
    const listed = entries.find((entry) => deps.isFileKey(entry.key.blob));

    if (listed === undefined) {
      return null;
    }

    const fingerprint = listed.record.fingerprint;

    return buildConflictRefusal(
      'ssh-key',
      fingerprint,
      `key ${fingerprint} is in authorized_keys too, where it has every imp; delete that line, then unbind it`,
    );
  };

  const toFullToken = (record: Readonly<TokenRecord>): Token => ({
    ...toToken(record),
    sshKeys: listKeys(record.id).map((entry) => toSshKey(entry)),
  });

  const readToken = async (record: Readonly<TokenRecord>): Promise<Token> => ({
    ...toFullToken(record),
    staleGrantable: await readStaleGrantable(storage.readSecretGeneration, record.grantable),
  });

  const buildKeyEntry = (tokenId: string, line: string): KeyEntry | Refused => {
    const key = tools.parsePublicKey(line);

    if (typeof key === 'string') {
      return buildRefused('BAD_REQUEST', `not an SSH public key: ${key}`);
    }

    const fingerprint = tools.formatKeyFingerprint(key.blob);

    if (keysByFingerprint.has(fingerprint)) {
      return buildConflictRefusal('ssh-key', fingerprint, `key ${fingerprint} is bound to a token`);
    }

    if (deps.isFileKey(key.blob)) {
      return buildConflictRefusal(
        'ssh-key',
        fingerprint,
        `key ${fingerprint} is in authorized_keys, where it has every imp; delete that line, then bind it`,
      );
    }

    const record: TokenSshKeyRecord = {
      id: randomBytes(12).toString('base64url'),
      tokenId,
      fingerprint,
      publicKey: `${key.type} ${key.blob.toString('base64')}`,
      comment: key.comment,
      createdAt: new Date(deps.now()),
    };

    return { record, key };
  };

  const authenticate = (secret: string): Principal | null => {
    const parsed = tools.parseOpaqueToken(SECRET_PREFIX, secret);
    const record = parsed === null ? undefined : byId.get(parsed.id);

    if (parsed !== null && record !== undefined) {
      return tools.isSameDigest(
        tools.hashSecret(parsed.secret),
        Buffer.from(record.secretHash, 'hex'),
      )
        ? buildTokenPrincipal(record, deps.hostId)
        : null;
    }

    return tools.isSameDigest(tools.hashSecret(secret), rootHash) ? rootPrincipal : null;
  };

  const findById = (id: string): Principal | null => {
    if (id === ROOT_TOKEN_ID) {
      return rootPrincipal;
    }

    const record = byId.get(id);

    return record === undefined ? null : buildTokenPrincipal(record, deps.hostId);
  };

  return {
    list: () =>
      [...byId.values()]
        .map((record) => toFullToken(record))
        .toSorted((left, right) => left.name.localeCompare(right.name)),
    readTokens: () =>
      Promise.all(
        [...byId.values()]
          .toSorted((left, right) => left.name.localeCompare(right.name))
          .map((record) => readToken(record)),
      ),
    create: async (token, caller, by) => {
      if (token.name === ROOT_NAME || findByName(token.name) !== null) {
        return buildConflictRefusal('token', token.name, `token ${token.name} already exists`);
      }

      const access = resolveNewTokenAccess(token, caller);

      if (isRefused(access)) {
        return access;
      }

      const minted = tools.mintOpaqueToken(SECRET_PREFIX);
      const id = minted.id;
      const entries = buildKeyEntries(token.sshKeys ?? [], (line) => buildKeyEntry(id, line));

      if (isRefused(entries)) {
        return entries;
      }

      const grantable = await readGrantable(
        storage.readSecretGeneration,
        token.grantable ?? [],
        access.grants,
      );

      if (isRefused(grantable)) {
        return grantable;
      }

      const imageRefPrefix = token.imageRefPrefix ?? null;
      const unscoped = checkImageScope(imageRefPrefix, access.grants);

      if (unscoped !== null) {
        return unscoped;
      }

      const record: TokenRecord = {
        id,
        name: token.name,
        secretHash: tools.hashSecret(minted.secret).toString('hex'),
        scope: access.scope,
        imps: access.imps,
        grants: access.stored,
        grantable,
        imageRefPrefix,
        createdAt: new Date(deps.now()),
      };

      const refused = await writeTokenRecord(
        storage,
        record,
        entries.map((entry) => entry.record),
        by,
      );

      if (refused !== null) {
        return refused;
      }

      byId.set(id, record);

      for (const entry of entries) {
        keysByFingerprint.set(entry.record.fingerprint, entry);
      }

      return { token: await readToken(record), secret: minted.text };
    },
    update: async (name, change, by) => {
      const record = findByName(name);

      if (record === null) {
        return buildNotFoundRefusal('token', name);
      }

      const names = change.grantable;
      const unscoped = checkImageScope(change.imageRefPrefix ?? null, pickRecordGrants(record));

      if (unscoped !== null) {
        return unscoped;
      }

      const generations = change.generations;

      const written = await updateTokenRecord(storage, record.id, {
        ...(by !== undefined && { by }),
        ...(generations !== undefined && {
          check: (trx) =>
            checkGenerations((each) => storage.readSecretGeneration(each, trx), generations),
        }),
        ...(names !== undefined && {
          readGrantable: (trx) =>
            readGrantable(
              (each) => storage.readSecretGeneration(each, trx),
              names,
              pickRecordGrants(record),
            ),
        }),
        ...(change.imageRefPrefix !== undefined && { imageRefPrefix: change.imageRefPrefix }),
      });

      if (written === null) {
        return buildNotFoundRefusal('token', name);
      }

      if (isRefused(written)) {
        return written;
      }

      const updated: TokenRecord = {
        ...record,
        grantable: written.grantable,
        imageRefPrefix: written.imageRefPrefix,
      };

      byId.set(record.id, updated);

      if (written.reduced) {
        deps.onNarrow?.(record.id);
      }

      return { token: await readToken(updated), droppedGrants: written.dropped };
    },
    remove: async (name, by) => {
      const record = findByName(name);

      if (record === null) {
        return buildNotFoundRefusal('token', name);
      }

      const listed = checkNotInFile(listKeys(record.id));

      if (listed !== null) {
        return listed;
      }

      const refused = await removeTokenRecord(storage, record.id, by);

      if (refused !== null) {
        return refused;
      }

      byId.delete(record.id);

      for (const entry of listKeys(record.id)) {
        keysByFingerprint.delete(entry.record.fingerprint);
      }

      deps.onRemove(record.id);

      await deps.removeGrants(record.id);

      return null;
    },
    addKey: async (name, line, by) => {
      const record = findByName(name);

      if (record === null) {
        return buildNotFoundRefusal('token', name);
      }

      if (listKeys(record.id).length >= MAX_SSH_KEYS) {
        return buildRefused(
          'BAD_REQUEST',
          `token ${name} holds ${String(MAX_SSH_KEYS)} keys, the most it may`,
        );
      }

      const entry = buildKeyEntry(record.id, line);

      if (isRefused(entry)) {
        return entry;
      }

      const refused = await writeTokenSshKeyRecord(storage, entry.record, by);

      if (refused !== null) {
        return refused;
      }

      keysByFingerprint.set(entry.record.fingerprint, entry);

      return toSshKey(entry);
    },
    removeKey: async (name, fingerprint, by) => {
      const record = findByName(name);

      if (record === null) {
        return buildNotFoundRefusal('token', name);
      }

      const entry = keysByFingerprint.get(fingerprint);

      if (entry === undefined || entry.record.tokenId !== record.id) {
        return buildNotFoundRefusal('ssh-key', fingerprint);
      }

      const listed = checkNotInFile([entry]);

      if (listed !== null) {
        return listed;
      }

      const refused = await removeTokenSshKeyRecord(storage, entry.record.id, by);

      if (refused !== null) {
        return refused;
      }

      keysByFingerprint.delete(fingerprint);
      deps.onRemove(entry.record.id);

      return null;
    },
    findSshKey: (blob) => {
      const entry = keysByFingerprint.get(tools.formatKeyFingerprint(blob));
      const record = entry === undefined ? undefined : byId.get(entry.record.tokenId);

      if (entry === undefined || record === undefined) {
        return null;
      }

      const bound = buildTokenPrincipal(record, deps.hostId);

      return {
        key: entry.key,
        keyId: entry.record.id,
        principal: {
          ...bound,
          kind: 'ssh',
          credentialId: entry.record.id,
          revokedBy: [record.id, entry.record.id],
        },
      };
    },
    authenticate,
    findById,
    createRestored: async (tokens, keys) => {
      const restored: string[] = [];
      const skipped: { name: string; reason: string }[] = [];

      for (const record of tokens) {
        if (record.name === ROOT_NAME || findByName(record.name) !== null) {
          skipped.push({ name: record.name, reason: `a token named ${record.name} exists` });
          continue;
        }

        if (byId.has(record.id)) {
          skipped.push({ name: record.name, reason: `a token with id ${record.id} exists` });
          continue;
        }

        const entries: KeyEntry[] = [];

        for (const keyRecord of keys.filter((key) => key.tokenId === record.id)) {
          const key = tools.parsePublicKey(keyRecord.publicKey);

          if (typeof key === 'string') {
            skipped.push({ name: record.name, reason: `key ${keyRecord.fingerprint}: ${key}` });
          } else if (
            keysByFingerprint.has(keyRecord.fingerprint) ||
            entries.some((entry) => entry.record.fingerprint === keyRecord.fingerprint) ||
            deps.isFileKey(key.blob)
          ) {
            skipped.push({
              name: record.name,
              reason: `key ${keyRecord.fingerprint} is bound here already or in authorized_keys`,
            });
          } else {
            entries.push({ record: keyRecord, key: { ...key, comment: keyRecord.comment } });
          }
        }

        const refused = await writeTokenRecord(
          storage,
          record,
          entries.map((entry) => entry.record),
        );

        invariant(refused === null, 'A restore writes its tokens with no check of a caller.');

        byId.set(record.id, record);

        for (const entry of entries) {
          keysByFingerprint.set(entry.record.fingerprint, entry);
        }

        restored.push(record.name);
      }

      return { restored, skipped };
    },
  };
}

function toToken(record: Readonly<TokenRecord>): Omit<Token, 'sshKeys'> {
  return {
    name: record.name,
    scope: record.scope,
    imps: record.imps,
    ...(record.grants !== null && { grants: record.grants }),
    grantable: record.grantable.map((secret) => secret.name),
    imageRefPrefix: record.imageRefPrefix,
    createdAt: record.createdAt,
  };
}

function toSshKey(entry: Readonly<KeyEntry>): SshKey {
  return {
    fingerprint: entry.record.fingerprint,
    type: entry.key.type,
    comment: entry.record.comment,
  };
}

function buildKeyEntries(
  lines: readonly string[],
  build: (line: string) => KeyEntry | Refused,
): KeyEntry[] | Refused {
  const entries: KeyEntry[] = [];

  for (const line of lines) {
    const entry = build(line);

    if (isRefused(entry)) {
      return entry;
    }

    entries.push(entry);
  }

  const seen = new Set<string>();

  for (const entry of entries) {
    const fingerprint = entry.record.fingerprint;

    if (seen.has(fingerprint)) {
      return buildConflictRefusal('ssh-key', fingerprint, 'the same key is given twice');
    }

    seen.add(fingerprint);
  }

  return entries;
}

function checkImageScope(
  imageRefPrefix: string | null,
  grants: readonly AccessGrant[],
): Refused | null {
  return imageRefPrefix === null || isScopedManager(grants)
    ? null
    : buildRefused(
        'BAD_REQUEST',
        'a token that may add images needs a manage grant and none on all imps',
      );
}

// a token from before grants holds the one grant that its scope and imps make
function pickRecordGrants(record: Readonly<TokenRecord>): readonly AccessGrant[] {
  return record.grants ?? toLegacyGrants(record);
}
