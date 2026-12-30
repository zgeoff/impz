// larger than a number holds exactly, as many real guids are
export function buildStubDatasetGUID(txg: number): string {
  return String(18_446_744_073_709_551_615n - BigInt(txg));
}
