import type { Refused } from '../core/tables/refused';
import { toBuildRefusal } from './to-build-refusal';

export async function tryBuildWork<T>(work: () => Promise<T>): Promise<T | Refused> {
  try {
    return await work();
  } catch (error) {
    return toBuildRefusal(error);
  }
}
