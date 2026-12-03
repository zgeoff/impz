export function isSameSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);

  return leftSet.size === new Set(right).size && right.every((entry) => leftSet.has(entry));
}
