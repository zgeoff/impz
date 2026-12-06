import * as z from 'zod';
import { ImpRefSchema } from './imp-ref-schema';

// `oauth` is a caller that signed in to impd through its own OAuth server. An
// `oauth` secret kind is another thing: a refresh token for another service.
// `service` signs in with the client_credentials grant, with no person present.
export const ApiActorSchema = z.enum(['token', 'dashboard', 'ssh', 'tailnet', 'oauth', 'service']);

export type ApiActor = z.infer<typeof ApiActorSchema>;

// A row never holds the call's input, because adding a secret carries its value.
export const ApiCallSchema = z.object({
  at: z.date(),
  procedure: z.string(),
  actor: ApiActorSchema,

  actorName: z.string().optional(),

  // the imp's name, with its project before it as project/name
  imp: ImpRefSchema.optional(),

  outcome: z.string(),
  durationMs: z.int().nonnegative(),

  detail: z.string().optional(),
});

export type ApiCall = z.infer<typeof ApiCallSchema>;
