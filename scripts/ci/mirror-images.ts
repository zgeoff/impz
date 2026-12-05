import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { $ } from 'bun';
import { collectMirrorCopies } from './collect-mirror-copies.ts';

// Copies each image of the repository's mirror on ghcr.io that mirrored-images.txt names, and is
// missing there, from Docker Hub. The copy keeps the pinned digest, and the script fails when the
// mirror then lacks that digest. Run it logged in to ghcr.io with write access.
async function main(): Promise<void> {
  const list = readFileSync(join(import.meta.dir, 'mirrored-images.txt'), 'utf8');

  for (const copy of collectMirrorCopies([list])) {
    const isMirrored = await probeImage(copy.destination);

    if (isMirrored) {
      console.log(`${copy.destination} is in the mirror already`);
      continue;
    }

    const [name = '', digest = ''] = copy.destination.split('@');
    const digestTag = `${name.replace(/:[^:/]*$/u, '')}:${digest.replace(':', '-')}`;

    await $`docker buildx imagetools create --prefer-index=false --tag ${name} --tag ${digestTag} ${copy.source}`;

    const isCopied = await probeImage(copy.destination);

    if (!isCopied) {
      throw new Error(`${copy.destination} is still missing after the copy: its digest changed`);
    }

    console.log(`copied ${copy.source} to ${copy.destination}`);
  }
}

async function probeImage(reference: string): Promise<boolean> {
  const inspected = await $`docker buildx imagetools inspect ${reference}`.nothrow().quiet();

  return inspected.exitCode === 0;
}

if (import.meta.main) {
  await main();
}
