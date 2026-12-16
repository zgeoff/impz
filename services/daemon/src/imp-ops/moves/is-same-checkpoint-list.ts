// whether two lists name the same checkpoints in the same order
export function isSameCheckpointList(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((id, index) => id === second[index]);
}
