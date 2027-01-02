import { buildRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';

const storedEnds = new WeakSet<Refused>();

// The refusal that a stored operation ended with, as its row keeps it. The same code from work that
// still runs can mean that the next start of impd finishes the work.
export function buildStoredEndRefusal(code: string, message: string): Refused {
  const refused = buildRefused(code, message);

  storedEnds.add(refused);

  return refused;
}

export function isStoredEnd(refused: Refused): boolean {
  return storedEnds.has(refused);
}
