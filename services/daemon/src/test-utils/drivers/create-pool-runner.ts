import { join } from 'node:path';
import * as z from 'zod';
import type { CommandRunner } from '../../platform/process/command-runner';
import type { Resource } from './types';

const Result = z.object({ exitCode: z.number(), stdout: z.string(), stderr: z.string() });

export function createPoolRunner(resource: Readonly<Resource>): CommandRunner {
  return async (args, options) => {
    const response = await fetch('http://localhost/', {
      unix: join(resource.directory, 'pool.sock'),
      method: 'POST',
      body: JSON.stringify(args),
      signal: options?.signal ?? null,
    });

    const body: unknown = await response.json();

    return Result.parse(body);
  };
}
