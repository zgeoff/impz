import type { Imp, Owner, State } from '@impz/daemon/host/core/imp';
import type { ImpID } from '@impz/daemon/host/core/types';

// What a client reads of an imp from its row alone, under the names of the API. imps.get adds the
// fields of the features and those that are measured. The event for an imp that left its caller's
// sight has only these.
export interface CoreFields {
  readonly id: ImpID;
  readonly name: string;
  readonly project?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly owner?: Owner;
  readonly image: string;
  readonly state: State;
  readonly error?: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
  readonly diskMib: number;
  readonly cpu: { readonly limit: number | null; readonly weight: number };
  readonly backup: boolean;
  readonly slot: number;
  readonly httpPort: number;
  readonly createdAt: Date;
  readonly lastActiveAt: Date;
  readonly lastRequestAt?: Date;
  readonly sleptAt?: Date;
  readonly holdUntil?: Date;
}

export type ShowCore = (imp: Imp) => CoreFields;
