import type * as z from 'zod';
import { ImpdError } from '../../platform/errors/impd-error';
import { AccessPartSchema } from './access-part-schema';
import type { AccessParts } from './read-access-parts';
import { SecretsPartSchema } from './secrets-part-schema';
import type { SecretsPart } from './secrets-part-schema';

export interface SavedAccess {
  readonly secrets: SecretsPart;
  readonly tokens: z.infer<typeof AccessPartSchema>['tokens'];
  readonly keys: z.infer<typeof AccessPartSchema>['keys'];
}

export function parseAccessParts(parts: AccessParts): SavedAccess {
  return {
    secrets: requireReadable('secrets', SecretsPartSchema.safeParse(parts.secrets.value)),
    ...requireReadable('access', AccessPartSchema.safeParse(parts.tokens.value)),
  };
}

function requireReadable<Output>(name: string, result: z.ZodSafeParseResult<Output>): Output {
  if (!result.success) {
    throw new ImpdError('PRECONDITION_FAILED', {
      message: `the part ${name} of the backup can't be read, as when a newer impd wrote it: upgrade this host`,
    });
  }

  return result.data;
}
