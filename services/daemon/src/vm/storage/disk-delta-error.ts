// a delta that breaks its format, which a move's receiver refuses
export class DiskDeltaError extends Error {
  override name = 'DiskDeltaError';
}
