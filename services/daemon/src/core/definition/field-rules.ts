import type { Definition } from '../write-imp/imp';

// What a copy is, and never which feature makes it. twin: a second imp beside the first. same: the one
// imp, in another place. kept: an imp made again from a copy that was put away.
export type CopyPath = 'twin' | 'same' | 'kept';

// carry: the copy brings it. ask: whoever creates the imp gives it. set: always this value.
type FieldRule<T> = 'carry' | 'ask' | { readonly set: T };

export type FieldRules = {
  readonly [Field in keyof Definition]-?: Readonly<
    Record<CopyPath, FieldRule<Definition[Field]>>
  > & {
    readonly new: Exclude<FieldRule<Definition[Field]>, 'carry'>;
  };
};

const CARRIED = { new: 'ask', twin: 'carry', same: 'carry', kept: 'carry' } as const;
const ASKED_OF_TWINS = { new: 'ask', twin: 'ask', same: 'carry', kept: 'carry' } as const;

export const FIELD_RULES = {
  name: { new: 'ask', twin: 'ask', same: 'carry', kept: 'ask' },
  project: ASKED_OF_TWINS,
  labels: ASKED_OF_TWINS,
  owner: ASKED_OF_TWINS,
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
  needsNewIdentity: { new: 'ask', twin: { set: true }, same: 'carry', kept: 'ask' },
  needsDiskGrow: CARRIED,
  coldBoots: { new: { set: [] }, twin: { set: [] }, same: 'carry', kept: { set: [] } },
} as const satisfies FieldRules;

// the fields that a path makes the creator give
type Asked<P extends CopyPath | 'new'> = {
  readonly [
    Field in keyof Definition as (typeof FIELD_RULES)[Field][P] extends 'ask' ? Field : never
  ]: Definition[Field];
};

export type Given<P extends CopyPath | 'new'> = P extends unknown
  ? keyof Asked<P> extends never
    ? never
    : Asked<P>
  : never;
