import * as z from 'zod';
import { buildExitError } from '../../../platform/process/build-exit-error';
import type { CommandRunner } from '../../../platform/process/command-runner';

const OciConfigSchema = z.object({
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/v),

  // the platform of the manifest the digest names; an oci-fetch from before guest architectures
  // prints none
  architecture: z.string().optional(),
  config: z.record(z.string(), z.unknown()).nullable(),
});

export type OciConfig = z.infer<typeof OciConfigSchema>;

export async function readOciConfig(
  ref: string,
  signal: AbortSignal,
  run: CommandRunner,
): Promise<OciConfig> {
  const argv = ['oci-fetch', 'config', ref];

  const result = await run(argv, { signal });

  signal.throwIfAborted();

  if (result.exitCode !== 0) {
    throw buildExitError(argv, result);
  }

  return OciConfigSchema.parse(JSON.parse(result.stdout));
}
