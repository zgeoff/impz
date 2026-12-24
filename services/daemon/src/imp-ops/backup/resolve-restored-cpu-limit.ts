interface RestoredCpuLimit {
  readonly limit: number | null;
  readonly lowered: { readonly from: number; readonly to: number } | null;
}

export function resolveRestoredCpuLimit(
  backedUpLimit: number | null,
  hostCpus: number,
): RestoredCpuLimit {
  return backedUpLimit === null || backedUpLimit <= hostCpus
    ? { limit: backedUpLimit, lowered: null }
    : { limit: hostCpus, lowered: { from: backedUpLimit, to: hostCpus } };
}
