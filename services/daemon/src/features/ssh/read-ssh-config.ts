import * as z from 'zod';

export const SshEnvSchema = z.object({
  IMP_SSH_PORT: z.coerce.number().pipe(z.int().min(0).max(65_535)).default(22),
  IMP_SSH_AUTHORIZED_KEYS: z.enum(['true', 'false']).default('true'),
});

export interface SshSettings {
  readonly sshPort: number | null;
  readonly sshAuthorizedKeys: boolean;
}

export function readSshConfig(env: z.infer<typeof SshEnvSchema>): SshSettings {
  return {
    sshPort: env.IMP_SSH_PORT === 0 ? null : env.IMP_SSH_PORT,
    sshAuthorizedKeys: env.IMP_SSH_AUTHORIZED_KEYS === 'true',
  };
}
