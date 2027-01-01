import invariant from 'tiny-invariant';
import { buildCopyInput } from '../core/definition/build-copy-input';
import { resolveImportedPolicy } from '../services/network-policy/resolve-imported-policy';
import type { BackupServiceDeps } from './create-parts';

type WantedImp = Parameters<BackupServiceDeps['imps']['prepareImp']>[0];

// Reads what a backup says about an imp into the input of its create
export function buildRestoredInput(wanted: WantedImp, onUnknownPolicy: (mode: string) => void) {
  const copy = wanted.copy;
  const policy = copy.parts['network-policy'];
  const grants = copy.parts.grants;

  invariant(policy && grants, 'a backup states the policy and the grants of each imp');

  const fields = buildCopyInput({
    path: 'kept',
    copy,
    given: { name: wanted.name, needsNewIdentity: wanted.needsNewIdentity },
  });

  return {
    input: {
      ...fields,
      id: wanted.id,
      name: wanted.name,
      image: {
        kind: 'absent' as const,
        name: wanted.image.name,
        digest: fields.imageDigest,
        arch: wanted.image.arch,
      },
      policy: resolveImportedPolicy({
        mode: policy.mode,
        allow: policy.allow,
        onUnknown: onUnknownPolicy,
      }),
      cpuLimit: wanted.cpuLimit,
    },
    grants,
    networks: policy.networks,
  };
}
