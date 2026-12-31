import * as z from 'zod';

// The part is stored for good, and refuses a field it doesn't know: a secret whose new limit was
// dropped would reach more than it did.
const SecretSchema = z.strictObject({
  name: z.string(),
  kind: z.string(),
  rules: z.json(),
  env: z.json(),

  // names the binding, so that a grant of an old one never takes a new one
  generation: z.string(),

  // the name of the file that held the value; no backup has the value
  valueFile: z.string(),
  githubApp: z.json(),
  oauth: z.json(),
  createdAtMs: z.int(),
});

export const SecretsPartSchema = z.array(SecretSchema).readonly();

export type SecretsPart = z.infer<typeof SecretsPartSchema>;
