import invariant from 'tiny-invariant';
import { buildCopyInput } from '../../core/definition/build-copy-input';
import type { AbsentImage } from '../../platform/db/image-record';
import { resolveImportedPolicy } from '../../platform/db/resolve-imported-policy';
import type { RestoredImage } from './pick-restored-image';
import { resolveRestoredCpuLimit } from './resolve-restored-cpu-limit';
import type { RestorableImp } from './types';

interface RestoredInputFacts {
  readonly imp: Pick<RestorableImp, 'id' | 'copy'>;
  readonly name: string;
  readonly image: RestoredImage;

  // the ID the imp gets when the one it had is taken on this host; null when it is free
  readonly newID: string | null;
  readonly hostCpus: number;
  readonly onUnknownPolicy: (mode: string) => void;
}

// Reads what a backup says about an imp into the input of its create
export function buildRestoredInput(facts: RestoredInputFacts) {
  const copy = facts.imp.copy;
  const policy = copy.parts['network-policy'];
  const grants = copy.parts.grants;

  invariant(policy && grants, 'a backup states the policy and the grants of each imp');

  const fields = buildCopyInput({
    path: 'kept',
    copy,
    given: {
      name: facts.name,
      needsNewIdentity: facts.newID !== null || copy.definition.needsNewIdentity,
    },
  });

  const cpu = resolveRestoredCpuLimit(fields.cpuLimit, facts.hostCpus);

  const image: AbsentImage = {
    kind: 'absent',
    name: facts.image.name,
    digest: fields.imageDigest,
    arch: facts.image.arch,
  };

  return {
    input: {
      id: facts.newID ?? facts.imp.id,
      ...fields,
      name: facts.name,
      image,
      policy: resolveImportedPolicy({
        mode: policy.mode,
        allow: policy.allow,
        onUnknown: facts.onUnknownPolicy,
      }),
      cpuLimit: cpu.limit,
    },
    grants,
    networks: policy.networks,
    loweredCpu: cpu.lowered,
  };
}
