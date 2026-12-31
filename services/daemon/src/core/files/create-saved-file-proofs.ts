import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { isArrivalFinalKey } from '../../platform/build-arrival-keys';
import type { ArtifactRow } from '../../platform/db/artifact-row';
import type { Transactions } from '../tables/create-transactions';
import type { FilesID } from '../tables/types';
import { buildFileMetadata, readFileMetadata } from './read-file-metadata';
import { readReadyFile } from './read-ready-file';
import type { FileStorage } from './types';

export function createSavedFileProofs(
  transactions: Transactions,
  storage: Pick<FileStorage, 'prove'>,
) {
  const verified = new Map<
    string,
    { readonly storedDigest: string | null; readonly digest: string }
  >();

  const remember = (key: string, storedDigest: string | null, digest: string): void => {
    verified.set(key, { storedDigest, digest });
  };

  const read = (row: Readonly<ArtifactRow>): string | null => {
    const cached = verified.get(row.storage_key);

    if (cached?.storedDigest === row.digest) {
      return cached.digest;
    }

    const raw: unknown = JSON.parse(row.parts);
    const parts = z.array(z.string()).parse(raw);
    const isPlainLegacyDisk = row.meta === null && parts.length === 1 && parts[0] === 'disk';
    const meta: unknown = row.meta === null ? null : JSON.parse(row.meta);

    // the stored digest covers a size that the row states, and the digest of saved files doesn't
    const isPlainArrival =
      isArrivalFinalKey(row.storage_key) && !(isRecord(meta) && 'diskBytes' in meta);

    return row.parent_id === null && (isPlainArrival || isPlainLegacyDisk) ? row.digest : null;
  };

  const prove = async (
    id: string,
    signal: AbortSignal,
    chain: ReadonlySet<string>,
  ): Promise<string> => {
    signal.throwIfAborted();

    invariant(!chain.has(id), `Files ${id} are their own ancestor.`);

    const row = await readReadyFile(transactions.read(), id);

    if (row === undefined) {
      throw new Error(`Files ${id} are missing.`);
    }

    const digest = read(row);

    if (digest !== null) {
      return digest;
    }

    const parentDigest =
      row.parent_id === null ? null : await prove(row.parent_id, signal, new Set([...chain, id]));

    const metadata = readFileMetadata(row.meta, row.origin_imp_id);

    const identity =
      metadata.origin === null
        ? null
        : { origin: metadata.origin, wasPending: metadata.wasPending };

    const computed = await storage.prove(
      {
        key: row.storage_key,
        hasMemory: metadata.memory !== null,
        systemDriveDigest: metadata.systemDriveDigest,
        kind: row.kind,
        parentDigest,
        meta: buildFileMetadata(metadata.memory, identity),
      },
      signal,
    );

    remember(row.storage_key, row.digest, computed);

    return computed;
  };

  return {
    read,
    remember,
    seal: async (ids: readonly FilesID[], signal: AbortSignal) => {
      for (const id of new Set(ids)) {
        await prove(id, signal, new Set());
      }
    },
  };
}
