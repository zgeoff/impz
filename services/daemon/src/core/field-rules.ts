import type { Definition } from './definition-schema';

export type CopyPath = 'fork' | 'move' | 'backup';

// carry: the copy brings it. ask: whoever creates the imp gives it. set: always this value.
type FieldRule<T> = 'carry' | 'ask' | { readonly set: T };

type FieldRules = {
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
  needsNewIdentity: { new: 'ask', fork: { set: true }, move: 'carry', backup: 'ask' },
  needsDiskGrow: CARRIED,
  coldBoots: { new: { set: [] }, fork: { set: [] }, move: 'carry', backup: { set: [] } },
} as const satisfies FieldRules;

interface PathRule {
  // the copy leaves its imp behind, so nothing may change that imp after the export
  readonly needsClaim: boolean;
}

export const PATH_RULES = {
  fork: { needsClaim: false },
  move: { needsClaim: true },
  backup: { needsClaim: false },
} as const satisfies Record<CopyPath, PathRule>;

type CarriedWhole = {
  readonly [Path in CopyPath]: {
    readonly [Field in keyof Definition]: (typeof FIELD_RULES)[Field][Path];
  }[keyof Definition];
};

// the paths whose copy needs nothing from whoever creates the imp
export type WholePath = {
  readonly [Path in CopyPath]: CarriedWhole[Path] extends 'carry' ? Path : never;
}[CopyPath];
