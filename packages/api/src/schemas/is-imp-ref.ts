import { parseImpRef } from './parse-imp-ref';

export function isImpRef(text: string): boolean {
  return parseImpRef(text) !== null;
}
