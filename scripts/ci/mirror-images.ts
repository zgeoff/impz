import { $ } from 'bun';
import { collectMirrorCopies } from './collect-mirror-copies.ts';
import { readMirrorFiles } from './read-mirror-files.ts';

// Copies each image of the repository's mirror on ghcr.io that its files name, and is missing
// there, from Docker Hub. The copy keeps the pinned digest, and the script fails when the mirror
// then lacks that digest. Run it from the repo's root, logged in to ghcr.io with write access.
async function main(): Promise<void> {
  const files = await readMirrorFiles(process.cwd());

  for (const copy of collectMirrorCopies(files.map((file) => file.text))) {
    const isMirrored = await probeImage(copy.destination);

    if (isMirrored) {
      console.log(`${copy.destination} is in the mirror already`);
      continue;
    }

    await $`docker buildx imagetools create --tag ${copy.destination.replace(/@.*$/u, '')} ${copy.source}`;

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
