import { runImpdScript } from './run-impd-script';

export function buildKeptCopyScript(impID: string): string {
  return [
    "const { readSavedFiles } = await load('core/files/read-saved-files');",
    "const { readArtifact } = await load('core/files/artifacts/read-artifact');",
    'const storage = { readDiskBytes: async () => null };',
    `const kept = { holder: 'backup:kept', label: ${JSON.stringify(impID)} };`,
    'const [copy] = await readSavedFiles(db, storage, kept, () => null);',
    'const artifact = copy && (await readArtifact(db, copy.id));',
    "console.log(artifact?.storageKey ?? '');",
  ].join('\n');
}

export function toKeptCopyPath(impID: string, storageKey: string): string {
  if (storageKey === '') {
    throw new Error(`the last backup kept no copy of ${impID}`);
  }

  return `/var/lib/imp/artifacts/${storageKey}/disk.ext4`;
}

// The disk that a backup run on XFS keeps of an imp that didn't run, for the next run to upload
export async function readKeptCopyPath(impID: string): Promise<string> {
  const storageKey = await runImpdScript(buildKeptCopyScript(impID));

  return toKeptCopyPath(impID, storageKey.trim());
}
