import { buildCopyInput } from '../core/definition/build-copy-input';
import type { ForkDeps } from './create-parts';

type AskedFork = Parameters<ForkDeps['requireCreatable']>[0];

// what a create needs to make a fork of the source, all but the fork's disk
export function buildForkInput(asked: Omit<AskedFork, 'caller'>) {
  const source = asked.source;
  const definition = source.copy.definition;

  return {
    ...buildCopyInput({ path: 'twin', copy: source.copy, given: asked.given }),
    image: {
      kind: 'absent' as const,
      name: definition.imageName,
      digest: definition.imageDigest,
      arch: source.image.arch,
    },
    imageArtifactId: source.image.artifactID,
    policy: source.copy.parts['network-policy'],
  };
}
