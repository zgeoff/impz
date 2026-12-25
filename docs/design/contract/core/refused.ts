import type { Json } from './types';

// Every expected "no" is a value. A transaction that ends in one rolls back.
export interface Refused {
  readonly kind: 'refused';
  readonly code: string;

  // The whole text that a caller reads: what is wrong, and what to do about it. A client prints it
  // as it is, and never builds a text of its own from the code.
  readonly message: string;
  readonly data?: Json;
}

export function isRefused(value: unknown): value is Refused {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'refused';
}

export function buildRefused(code: string, message: string, data?: Json): Refused {
  return { kind: 'refused', code, message, ...(data !== undefined && { data }) };
}
