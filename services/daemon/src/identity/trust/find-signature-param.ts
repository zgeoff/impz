import type { SignatureInput } from './types';

export function findSignatureParam(
  input: Readonly<SignatureInput>,
  key: string,
): string | number | null {
  return input.params.find(([name]) => name === key)?.[1] ?? null;
}
