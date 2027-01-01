import { VmSurvivedError } from '../../core/drivers/vm/vm-survived-error';

// the survivor that a failure names, through any chain of causes
export function findSurvivor(error: unknown): VmSurvivedError | null {
  const seen = new Set<unknown>();

  for (let link = error; link instanceof Error && !seen.has(link); link = link.cause) {
    if (link instanceof VmSurvivedError) {
      return link;
    }

    seen.add(link);
  }

  return null;
}
