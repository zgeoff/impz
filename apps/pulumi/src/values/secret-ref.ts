import { SecretNameSchema } from '@impz/api';
import * as z from 'zod';

// a secret that a Token or a Grant points at: a Secret resource's `ref`, or the name of a secret
// that Pulumi doesn't manage
export const SecretRefSchema = z.union([
  SecretNameSchema,
  z.strictObject({ name: SecretNameSchema, generation: z.string() }),
]);

export interface SecretRef {
  readonly name: string;
  readonly generation: string | null;
}

export function toSecretRef(ref: z.infer<typeof SecretRefSchema>): SecretRef {
  return typeof ref === 'string' ? { name: ref, generation: null } : ref;
}

export function writeSecretRef(ref: SecretRef): string | { name: string; generation: string } {
  return ref.generation === null ? ref.name : { name: ref.name, generation: ref.generation };
}
