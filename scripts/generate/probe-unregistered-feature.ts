import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

// Disk forks arrive before forks registers in step 17.6.
const UNREGISTERED_FORK_FILES = new Set([
  'build-source-changed-error.ts',
  'create-disk-fork.test.ts',
  'create-disk-fork.ts',
  'require-copy-source.ts',
  'require-same-copy-source.ts',
  'resolve-fork-input.ts',
  'resolve-live-fork-input.ts',
  'to-copy-target.ts',
  'types.ts',
]);

// The move readers, claims, holds and host trust arrive before moves registers in step 16.
const UNREGISTERED_MOVE_FILES = new Set([
  'can-keep-move-grants.test.ts',
  'can-keep-move-grants.ts',
  'check-send-offer.ts',
  'claim-and-halt.ts',
  'move-claims.ts',
  'move-file-holds.ts',
  'move-header.test.ts',
  'move-header.ts',
  'parse-set-header.ts',
  'read-send-index.ts',
  'remove-staged-imp.test.ts',
  'remove-staged-imp.ts',
  'remove-unused-move-set-holds.ts',
  'require-parsed-header.ts',
  'sets/annotations-schema.ts',
  'sets/collect-index-artifact-ids.ts',
  'sets/constants.ts',
  'sets/create-fetch-publication.ts',
  'sets/digest-schema.ts',
  'sets/oci-index-schema.ts',
  'sets/to-sha256-digest.ts',
  'sets/types.ts',
  'settle-move-operations.ts',
  'trust/build-content-digest.ts',
  'trust/build-signature-base.test.ts',
  'trust/build-signature-base.ts',
  'trust/build-token-cursor.ts',
  'trust/constants.ts',
  'trust/create-trust-bundle.ts',
  'trust/find-signature-param.ts',
  'trust/find-signing-key.ts',
  'trust/format-quoted-string.ts',
  'trust/format-signature-params.ts',
  'trust/is-content-digest-matching.test.ts',
  'trust/is-content-digest-matching.ts',
  'trust/load-or-create-host-key.test.ts',
  'trust/load-or-create-host-key.ts',
  'trust/parse-content-digest.test.ts',
  'trust/parse-content-digest.ts',
  'trust/parse-signature-input.test.ts',
  'trust/parse-signature-input.ts',
  'trust/parse-signature.test.ts',
  'trust/parse-signature.ts',
  'trust/pick-trust-action.test.ts',
  'trust/pick-trust-action.ts',
  'trust/sign-message.test.ts',
  'trust/sign-message.ts',
  'trust/types.ts',
  'undo-unrecorded-move-set.test.ts',
  'undo-unrecorded-move-set.ts',
]);

const UNREGISTERED_FILES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['forks', UNREGISTERED_FORK_FILES],
  ['moves', UNREGISTERED_MOVE_FILES],
]);

export function probeUnregisteredFeature(tree: string, root: string): boolean {
  const files = tree === 'features' ? UNREGISTERED_FILES.get(basename(root)) : undefined;

  if (files === undefined || existsSync(join(root, 'public.ts'))) {
    return false;
  }

  const entries = readdirSync(root, { recursive: true, withFileTypes: true });

  const folders = new Set([...files].map((file) => dirname(file)));

  return (
    entries.length > 0 &&
    entries.every((entry) => {
      const path = relative(root, join(entry.parentPath, entry.name));

      return entry.isDirectory() ? folders.has(path) : entry.isFile() && files.has(path);
    })
  );
}
