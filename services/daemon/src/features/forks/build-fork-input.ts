import type { PrincipalId } from '@impz/api';
import type { PartCaller } from '../../api/types';
import { buildCopyInput } from '../../core/definition/build-copy-input';
import type { SourceCopy } from './types';

interface Given {
  readonly name: string;

  // the source's when left out, and none when null
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
}

interface Maker {
  readonly principal: PartCaller['principal'];
  readonly owner: PrincipalId | null;
}

// what a create needs to make a fork of the source, all but the fork's disk
export function buildForkInput(source: SourceCopy, given: Given, maker: Maker) {
  const definition = source.copy.definition;

  return {
    ...buildCopyInput({
      path: 'twin',
      copy: source.copy,
      given: {
        name: given.name,
        owner: maker.owner,
        project: given.project === undefined ? definition.project : given.project,
        labels: given.labels ?? definition.labels,
      },
    }),
    image: {
      kind: 'absent' as const,
      name: definition.imageName,
      digest: definition.imageDigest,
      arch: source.image.arch,
    },
    imageArtifactId: source.image.artifactID,
    policy: source.copy.parts['network-policy'],
    caller: maker.principal,
  };
}
