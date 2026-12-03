import { collectUnmirroredImages } from './collect-unmirrored-images.ts';
import { readMirrorFiles } from './read-mirror-files.ts';

// Fails when a file that a slow test pulls from names an image outside the repository's mirror on
// ghcr.io, or one that no digest pins, so Docker Hub's pull limit never fails a main run. Run it
// from the repo's root.
async function main(): Promise<void> {
  const files = await readMirrorFiles(process.cwd());

  const unmirrored = collectUnmirroredImages(files);

  for (const image of unmirrored) {
    console.error(`${image} is not a digest-pinned image of ghcr.io/zgeoff/impz-mirror/`);
  }

  if (unmirrored.length > 0) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
