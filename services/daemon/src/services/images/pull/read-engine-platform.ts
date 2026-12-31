import * as z from 'zod';
import type { EngineRun } from '../types';
import { normalizePlatform } from './pick-repo-digest';

export async function readEnginePlatform(run: EngineRun, signal: AbortSignal): Promise<string> {
  const version = await run(
    ['docker', 'version', '--format', '{{json .Server.Os}} {{json .Server.Arch}}'],
    signal,
  );

  signal.throwIfAborted();

  if (version.exitCode !== 0) {
    throw new Error(`docker version: ${version.stderr.trim()}`);
  }

  const [os, arch] = z.tuple([z.string(), z.string()]).parse(
    version.stdout
      .trim()
      .split(' ')
      .map((part): unknown => JSON.parse(part)),
  );

  return normalizePlatform(os, arch);
}
