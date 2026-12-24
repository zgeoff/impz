import type { Definition } from './imp';

export type CopyPath = 'fork' | 'move' | 'backup';

// carry: the copy brings it. ask: whoever creates the imp gives it. set: always this value.
type FieldRule<T> = 'carry' | 'ask' | { readonly set: T };

export type FieldRules = {
  readonly [Field in keyof Definition]: Readonly<Record<CopyPath, FieldRule<Definition[Field]>>> & {
    readonly new: Exclude<FieldRule<Definition[Field]>, 'carry'>;
  };
};

const CARRIED = { new: 'ask', fork: 'carry', move: 'carry', backup: 'carry' } as const;
const ASKED_OF_FORKS = { new: 'ask', fork: 'ask', move: 'carry', backup: 'carry' } as const;

export const FIELD_RULES = {
  name: { new: 'ask', fork: 'ask', move: 'carry', backup: 'ask' },
  project: ASKED_OF_FORKS,
  labels: ASKED_OF_FORKS,
  owner: ASKED_OF_FORKS,
  imageName: CARRIED,
  imageDigest: CARRIED,
  vcpus: CARRIED,
  memoryMib: CARRIED,
  maxMemoryMib: CARRIED,
  cpuLimit: CARRIED,
  cpuWeight: CARRIED,
  diskBytes: CARRIED,
  httpPort: CARRIED,
  servicePorts: CARRIED,
  isBackedUp: CARRIED,

  // a restore must say whether the imp it came from still lives here
  needsNewIdentity: { new: 'ask', fork: { set: true }, move: 'carry', backup: 'ask' },
  needsDiskGrow: CARRIED,
  coldBoots: { new: { set: [] }, fork: { set: [] }, move: 'carry', backup: { set: [] } },
} as const satisfies FieldRules;

// the fields that a path makes the creator give
export type Given<P extends CopyPath | 'new'> = {
  readonly [
    Field in keyof Definition as (typeof FIELD_RULES)[Field][P] extends 'ask' ? Field : never
  ]: Definition[Field];
};
