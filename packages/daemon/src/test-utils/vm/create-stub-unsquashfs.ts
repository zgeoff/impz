import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatShellWord } from '@impz/shared/test-utils/format-shell-word';
import { buildMockELFHeader } from './build-mock-elf-header';

export interface StubUnsquashfsOptions {
  readonly directory: string;

  // the e_machine of the /imp-agent the stub prints
  readonly machine: number;
}

// An unsquashfs that prints an agent with the given machine, whatever drive it is asked to read.
export function createStubUnsquashfs(options: Readonly<StubUnsquashfsOptions>) {
  const bin = join(options.directory, 'bin');
  const agent = join(options.directory, 'imp-agent');

  mkdirSync(bin, { recursive: true });
  writeFileSync(agent, buildMockELFHeader(options.machine, 4096));

  const unsquashfs = join(bin, 'unsquashfs');

  writeFileSync(unsquashfs, `#!/bin/sh\ncat ${formatShellWord(agent)}\n`);
  chmodSync(unsquashfs, 0o755);

  return { path: `${bin}:${process.env['PATH'] ?? ''}` };
}
