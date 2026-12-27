import type { Given } from '@impz/daemon/host/core/field-rules';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { Json } from '@impz/daemon/host/core/types';
import type { EgressPolicy } from '../services/network-policy';
import type { Waits } from './changed';

// the input of imps.create, on the wire
export interface CreateInput extends Waits {
  readonly name?: string;
  readonly project?: string;
  readonly labels?: Readonly<Record<string, string>>;

  // left out is the host's default image
  readonly image?: string;
  readonly vcpus?: number;
  readonly memoryMib?: number;
  readonly maxMemoryMib?: number;
  readonly diskMib?: number;
  readonly httpPort?: number;
  readonly policy?: EgressPolicy;
  readonly cpuLimit?: number | null;
  readonly cpuWeight?: number;
  readonly networks?: readonly string[];
  readonly backup?: boolean;
  readonly retryKey?: string;
}

// the input of system.fits, on the wire
export type FitInput = Omit<CreateInput, 'retryKey' | 'waitSeconds'>;

export interface FitReason {
  readonly code: string;
  readonly message: string;
  readonly data?: Json;
}

// the answer of system.fits
export interface Fit {
  readonly fits: boolean;
  readonly reasons: readonly FitReason[];
  readonly sleepsOthers: boolean;
  readonly freeMemoryMib: number;
  readonly freeDiskBytes: number;
}

// the same question inside impd, with every default filled in
export interface FitAsk {
  // all that a create says of the imp but for what its image and its caller decide
  readonly given: Omit<
    Given<'new'>,
    'imageName' | 'imageDigest' | 'needsNewIdentity' | 'needsDiskGrow' | 'owner'
  >;
  readonly image: string | null;
  readonly policy: EgressPolicy;
  readonly networks: readonly string[];
}

export type CheckFit = (ask: FitAsk) => Promise<Refused | null>;
