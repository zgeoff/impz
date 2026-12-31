import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import invariant from 'tiny-invariant';

// The files of the stub ZFS's datasets and snapshots, in real folders under its root dir. `mounts`
// maps each mount folder to the dataset mounted there.
export function buildStubZfsFiles(rootDir: string, mounts: ReadonlyMap<string, string>) {
  // A real unmount hides a dataset's files and a mount shows them again, so the fake moves them
  // aside and back, and a renamed dataset takes its files along.
  const buildStashDir = (name: string): string =>
    join(rootDir, '.fake-zfs-stash', name.replaceAll('/', '__'));

  // A snapshot keeps the files its dataset held, and a clone starts with them, so the fake copies
  // them into the snapshot's stash and from there into the clone's.
  const readFilesDir = (name: string): string => {
    const mounted = [...mounts.entries()].find(
      ([directory, dataset]) => dataset === name && directory !== rootDir,
    );

    return mounted?.[0] ?? buildStashDir(name);
  };

  return {
    buildStashDir,
    readFilesDir,

    // cp keeps a disk's holes, which Bun's copy fills with zeros on a tmpfs, such as CI's TMPDIR
    copyFiles: (from: string, to: string): void => {
      if (existsSync(from)) {
        mkdirSync(dirname(to), { recursive: true });
        invariant(Bun.spawnSync(['cp', '-rT', '--sparse=always', from, to]).exitCode === 0);
      }
    },

    // the files of a renamed dataset or snapshot go with it
    renameStash: (from: string, to: string): void => {
      if (existsSync(buildStashDir(from))) {
        renameSync(buildStashDir(from), buildStashDir(to));
      }
    },

    stashFiles: (directory: string, name: string): void => {
      if (!existsSync(directory)) {
        return;
      }

      const files = readdirSync(directory);

      if (files.length === 0) {
        return;
      }

      const stash = buildStashDir(name);

      mkdirSync(stash, { recursive: true });

      for (const file of files) {
        renameSync(join(directory, file), join(stash, file));
      }
    },

    restoreFiles: (directory: string, name: string): void => {
      const stash = buildStashDir(name);

      if (!existsSync(stash) || !existsSync(directory)) {
        return;
      }

      for (const file of readdirSync(stash)) {
        renameSync(join(stash, file), join(directory, file));
      }

      rmSync(stash, { recursive: true, force: true });
    },

    // A stream carries the top-level files of its snapshot, by name, as base64.
    readSnapshotFiles: (snapshot: string): Record<string, string> => {
      const directory = buildStashDir(snapshot);

      if (!existsSync(directory)) {
        return {};
      }

      return Object.fromEntries(
        readdirSync(directory)
          .toSorted()
          .flatMap((name) => {
            const path = join(directory, name);

            return lstatSync(path).isFile() ? [[name, readFileSync(path).toString('base64')]] : [];
          }),
      );
    },

    // A receive gives a stream's files to the dataset and its snapshot, as a clone does.
    writeReceivedFiles: (snapshot: string, files: Readonly<Record<string, string>>): void => {
      const [dataset = ''] = snapshot.split('@');

      if (Object.keys(files).length === 0) {
        return;
      }

      for (const directory of [readFilesDir(dataset), buildStashDir(snapshot)]) {
        mkdirSync(directory, { recursive: true });

        for (const [name, base64] of Object.entries(files)) {
          writeFileSync(join(directory, name), Buffer.from(base64, 'base64'));
        }
      }
    },
  };
}
