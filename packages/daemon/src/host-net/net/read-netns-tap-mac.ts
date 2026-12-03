import * as z from 'zod';
import { runCommand } from '../../platform/process/run-command';
import type { CommandRunner } from '../../platform/process/run-command';

const LinksSchema = z.array(z.object({ address: z.string() }));

// The MAC of a tap inside a network namespace, or null when the namespace or the tap is not there.
export async function readNetnsTapMac(
  netns: string,
  tap: string,
  run: CommandRunner = runCommand,
): Promise<string | null> {
  const result = await run(['ip', '-n', netns, '-j', 'link', 'show', tap]);

  if (result.exitCode !== 0) {
    return null;
  }

  const links = LinksSchema.safeParse(JSON.parse(result.stdout));

  return links.success ? (links.data[0]?.address ?? null) : null;
}
