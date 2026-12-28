export function pickDiskSwap(disk: string | null, stage: string | null, mark: string) {
  if (disk === mark) {
    return 'swapped';
  }

  if (stage !== mark) {
    return disk === null ? 'unsettled' : 'unchanged';
  }

  return disk === null ? 'install' : 'replace';
}
