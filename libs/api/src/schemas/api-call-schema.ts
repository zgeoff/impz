import * as z from 'zod';
import { ImpRefSchema } from './imp-ref-schema';

// `oauth` is a caller that signed in to impd's OAuth server, not an `oauth` secret kind (another
// service's refresh token). `service` signs in with client_credentials, with no person present.
// `host` is another impd that signed a move request.
export const ApiActorSchema = z.enum([
  'token',
  'dashboard',
  'ssh',
  'tailnet',
  'oauth',
  'service',
  'host',
]);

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
