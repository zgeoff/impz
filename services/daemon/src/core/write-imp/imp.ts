import type { HostFacts, ImpID } from '../tables/types';
import type { Claim } from './claim';

export type State = 'creating' | 'running' | 'sleeping' | 'stopped' | 'error';

export interface ColdBoot {
  readonly bootID: string;
  readonly cause: string;
  readonly atMs: number;
}

export interface Owner {
  readonly iss: string;
  readonly sub: string;
}

// Every field that makes an imp what it is. A new one fails to compile until FIELD_RULES has it.
export interface Definition {
  readonly name: string;
  readonly project: string | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly owner: Owner | null;
  readonly imageName: string;
  readonly imageDigest: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
  readonly cpuLimit: number | null;
  readonly cpuWeight: number;
  readonly diskBytes: number;
  readonly httpPort: number;

  // imps and their services share one space of host names, so the core holds both
  readonly servicePorts: Readonly<Record<string, number>>;
  readonly isBackedUp: boolean;
  readonly needsNewIdentity: boolean;
  readonly needsDiskGrow: boolean;
  readonly coldBoots: readonly ColdBoot[];
}

export interface Imp extends Definition {
  readonly id: ImpID;
  readonly state: State;
  readonly error: string | null;

  // never used twice, so a cache keyed by it can't outlive its VM
  readonly vmID: string | null;
  readonly slot: number;

  // without the token: whoever reads an imp can't end its claim
  readonly claim: Omit<Claim, 'token'> | null;
  readonly lastActiveAtMs: number;
  readonly lastRequestAtMs: number | null;

  // Until then nobody sleeps it for being unused. A copy starts with null, and for no end a feature
  // writes the largest safe integer.
  readonly awakeUntilMs: number | null;
  readonly createdAtMs: number;

  // what its VM or its sleeping memory was made with; null when it has neither
  readonly madeWith: HostFacts | null;

  // When its disk last could have changed. null while it has a VM. A backup made after it is still
  // the same disk.
  readonly diskChangedAtMs: number | null;

  // A kernel fault holds the disk until the host reboots, even if the boot ID was unavailable.
  readonly hasHostFaultHold: boolean;
  readonly hostFaultBootID: string | null;
  readonly sleptAtMs: number | null;
  readonly wakes: number;
  readonly awakeMs: number;

  // From memory, at the moment of the read. Busy: somebody has the imp's turn. A claim isn't busy.
  readonly isBusy: boolean;

  // open uses, by the name that each opener counts under
  readonly uses: Readonly<Record<string, number>>;
}

// What a reference to an imp finds: enough to check a call, before anyone reads the rest
export type ReferencedImp = Pick<Imp, 'id' | 'name' | 'project' | 'owner' | 'labels' | 'claim'>;

// Proof that the core let a write about this imp through, in this transaction. A row about an imp
// can't be written without it, and using it in another transaction throws.
export type { WritableImp } from '../tables/create-transactions';

type SizeField = 'vcpus' | 'memoryMib' | 'maxMemoryMib' | 'diskBytes';

export type ImpSize = { readonly [Field in SizeField]?: Definition[Field] };

// what the core alone writes, or what a create settles for good
type FixedField =
  | 'imageName'
  | 'imageDigest'
  | 'isBackedUp'
  | 'needsNewIdentity'
  | 'needsDiskGrow'
  | 'coldBoots';

// what may change while a start is under way: no VM is built from it
type SettableField = Exclude<keyof Definition, SizeField | FixedField>;

export type ImpChange = { readonly [Field in SettableField]?: Definition[Field] } & {
  // logs no event and never goes back
  readonly lastActiveAtMs?: number;

  // logs no event; the one feature that keeps imps awake writes it, in the commit of its own rows
  readonly awakeUntilMs?: number | null;
};
