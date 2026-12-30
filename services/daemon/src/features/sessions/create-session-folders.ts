import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { writeFileDurably, writeToDisk } from '../../platform/process/write-file-durably';

const FOLDER_NAME = /^[0-9a-f]{32}$/u;
const MARKER = '.session-folder';

export function createSessionFolders(dataDir: string) {
  const root = join(dataDir, 'session-logs');

  const locateFolder = (folder: string) => {
    if (!FOLDER_NAME.test(folder)) {
      throw new Error('Invalid session log folder identity');
    }

    return join(root, folder);
  };

  const linkFolder = (target: string, destination: string) => {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    symlinkSync(target, destination, 'dir');
    writeToDisk([root, dataDir]);
  };

  return {
    locateFolder,
    prepareFolder: (impDirectory: string, folder: string) => {
      const destination = locateFolder(folder);

      if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) {
        return;
      }

      const parent = resolve(impDirectory, '.session-logs');
      const directory = join(parent, folder);

      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeToDisk([parent, impDirectory]);
      linkFolder(directory, destination);
    },
    adopt: (legacyPath: string, proposed: string) => {
      const legacy = resolve(legacyPath);
      const marker = join(legacy, MARKER);
      const source = lstatSync(legacy, { throwIfNoEntry: false });

      if (source === undefined) {
        return proposed;
      }

      if (!source.isDirectory()) {
        throw new Error('The legacy session log path is not a directory');
      }

      const seen = lstatSync(marker, { throwIfNoEntry: false });

      if (seen !== undefined && !seen.isFile()) {
        throw new Error('Invalid legacy session log marker');
      }

      const folder = seen === undefined ? proposed : readFileSync(marker, 'utf8');
      const destination = locateFolder(folder);
      const entry = lstatSync(destination, { throwIfNoEntry: false });

      if (
        entry !== undefined &&
        (!entry.isSymbolicLink() || readlinkSync(destination) !== legacy)
      ) {
        throw new Error('Session log destination belongs to another imp');
      }

      // A restored pre-upgrade database can still open this directory. The marker
      // lets a later upgrade recover the same identity after SQLite rolls back.
      if (seen === undefined) {
        writeFileDurably(marker, folder, { mode: 0o600 });
      }

      if (entry === undefined) {
        linkFolder(legacy, destination);
      } else {
        writeToDisk([root, dataDir]);
      }

      return folder;
    },
    listFolders: () =>
      lstatSync(root, { throwIfNoEntry: false }) === undefined
        ? []
        : readdirSync(root).filter((folder) => FOLDER_NAME.test(folder)),
    removeOrphans: (candidates: readonly string[], live: ReadonlySet<string>) => {
      for (const folder of candidates) {
        if (!live.has(folder)) {
          const path = locateFolder(folder);

          // A database restore can hide a row while leaving its imp's files on disk.
          if (
            lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
            lstatSync(readlinkSync(path), { throwIfNoEntry: false })?.isDirectory() === true
          ) {
            continue;
          }

          rmSync(path, { recursive: true, force: true });
        }
      }
    },
  };
}
