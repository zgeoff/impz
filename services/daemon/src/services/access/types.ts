import type { CallerAccess, ImpRef } from '@impz/api';
import type { ImageRecord } from '../../platform/db/image-record';
import type { ImpRecord } from '../../platform/db/list-imps';

export interface CallAccessReaders {
  readonly readImp: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly readSecretGeneration: (name: string) => Promise<string | null>;
  readonly readImage: (name: string) => Promise<Pick<ImageRecord, 'ref'> | undefined>;
}

export interface CallAccessRequest {
  readonly procedure: string;
  readonly access: Readonly<CallerAccess> | null;
  readonly input: unknown;
  readonly onClaimedImp?: 'refused' | 'answers' | 'names no imp';
}

export type ResolvedImps = Readonly<Record<string, ImpRecord>>;
