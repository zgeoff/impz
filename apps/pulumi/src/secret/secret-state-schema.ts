import { SecretNameSchema } from '@impz/api';
import * as z from 'zod';
import { isRecord } from '../values/is-record';
import { SecretInputsSchema } from './secret-inputs-schema';

const SecretRefStateSchema = z.object({ name: SecretNameSchema, generation: z.string() });

// what the provider keeps in state: the inputs, without a value after an import, and impd's
// answers. An older provider saved every field the program set, so state ignores the ones inputs
// refuse.
export const SecretStateSchema = SecretInputsSchema.extend({
  binding: z.preprocess(dropInstallationID, SecretInputsSchema.shape.binding),
  value: SecretInputsSchema.shape.value.optional(),
  ref: SecretRefStateSchema,
  status: z.enum(['ready', 'pending', 'needs_login', 'failed']).optional(),
}).strip();

// A provider before 9.0.0-rc.2 saved the installation a github-app secret pinned; impd now finds the
// installation by each grant's owner, so state drops the field it no longer takes.
function dropInstallationID(binding: unknown): unknown {
  if (!isRecord(binding) || !isRecord(binding['githubApp'])) {
    return binding;
  }

  const { installationId: _, ...githubApp } = binding['githubApp'];

  return { ...binding, githubApp };
}
