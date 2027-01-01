import type { GuestArch } from '@impz/api';
import invariant from 'tiny-invariant';
import { buildCopyInput } from '../core/definition/build-copy-input';
import type { ImpCopy } from '../core/definition/export-imp';
import { resolveImportedPolicy } from '../services/network-policy/resolve-imported-policy';
import { buildStagedArtifactId } from '../vm/storage/build-staged-artifact-id';
import type { ArrivedImp } from './assemble-moves';
import { buildArrivedMemoryName } from './build-arrived-memory-name';
import { MemoryNotesSchema } from './memory-notes-schema';

const MIB = 1024 * 1024;

interface ArrivedInputFacts {
  readonly copy: ImpCopy<'same'>;
  readonly arrived: Omit<ArrivedImp, 'also'>;
  readonly arch: GuestArch;

  // this host's files of the image that the imp was made from, null when it has none
  readonly imageArtifactId: string | null;
  readonly onUnknownPolicy: (mode: string) => void;
}

// Reads what a move says about an imp into the input of its create
export function buildArrivedInput(facts: ArrivedInputFacts) {
  const arrived = facts.arrived;
  const definition = facts.copy.definition;
  const policy = facts.copy.parts['network-policy'];

  invariant(policy, 'a move carries the policy of its imp');

  return {
    ...buildCopyInput({ path: 'same', copy: facts.copy }),
    id: arrived.id,

    // the imp keeps the name and digest that it came with, whatever this host calls the image
    image: {
      kind: 'absent' as const,
      name: definition.imageName,
      digest: definition.imageDigest,
      arch: facts.arch,
    },
    imageArtifactId: facts.imageArtifactId,
    diskFiles: { id: arrived.disk.id, diskBytes: Math.ceil(arrived.disk.bytes / MIB) * MIB },
    policy: resolveImportedPolicy({
      mode: policy.mode,
      allow: policy.allow,
      onUnknown: facts.onUnknownPolicy,
    }),
    networks: policy.networks,
    makesNetworks: true,
    claim: arrived.claim,
    ...(arrived.notes !== null && {
      memoryFiles: {
        id: buildStagedArtifactId('sleep', buildArrivedMemoryName(arrived.ticket)),
        link: MemoryNotesSchema.parse(arrived.notes).link,
      },
    }),
  };
}
