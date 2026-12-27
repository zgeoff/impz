import type { GrantFilter } from '@impz/api';

export function buildMoveAnnotations(
  impId: string,
  name: string,
  grants: readonly { secret: string; filter: GrantFilter }[] = [],
) {
  return {
    'dev.impz.move.header': JSON.stringify({
      version: 1,
      imp: {
        id: impId,
        name,
        vcpus: 1,
        memoryMib: 256,
        httpPort: 8080,
        diskBytes: 1024,
        cpu: { limit: null, weight: 100 },
        egress: { mode: 'open', allow: [] },
        grants: [],
        isIdentityResetPending: false,
        ...(grants.length > 0 && { filteredGrants: grants }),
      },
      image: {
        name: 'base',
        ref: 'base:latest',
        digest: 'sha256:base',
        sizeBytes: 6,
        source: 'oci',
        sourceImp: null,
        isIncluded: false,
      },
      checkpoints: [],
      streams: null,
    }),
  };
}
