import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import invariant from 'tiny-invariant';
import { probeStartupValue } from './probe-startup-value';

export function readPartFolders(source: string): Readonly<Record<string, string>> {
  const folders = new Map<string, string>();
  const names = new Set<string>();

  for (const tree of ['features', 'services']) {
    const root = join(source, tree);

    if (!existsSync(root)) {
      continue;
    }

    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const name = entry.name;

      invariant(entry.isDirectory(), `Expected a part folder: ${tree}/${name}`);
      invariant(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(name), `Invalid part name: ${name}`);
      invariant(!names.has(name), `Duplicate part name: ${name}`);

      names.add(name);

      const declaration = join(root, name, 'public.ts');

      if (probeStartupValue(tree, join(root, name))) {
        continue;
      }

      // The move readers, claims, holds and host trust arrive before moves registers in step 16.
      if (
        tree === 'features' &&
        name === 'moves' &&
        !existsSync(declaration) &&
        probeUnregisteredMoves(join(root, name))
      ) {
        continue;
      }

      // The backup readers, the checkpoints, the disk forks, tailnet names and templates arrive
      // before their features register in step 17.
      if (
        tree === 'features' &&
        ['backups', 'checkpoints', 'forks', 'tailnet-names', 'templates'].includes(name) &&
        !existsSync(declaration)
      ) {
        continue;
      }

      invariant(
        lstatSync(declaration, { throwIfNoEntry: false })?.isFile() === true,
        `Missing ${tree}/${name}/public.ts`,
      );

      if (tree === 'features') {
        const design = join(root, name, 'DESIGN.md');

        invariant(
          lstatSync(design, { throwIfNoEntry: false })?.isFile() === true,
          `Missing ${tree}/${name}/DESIGN.md`,
        );
      }

      folders.set(name, tree);
    }
  }

  return Object.fromEntries([...folders].toSorted(([left], [right]) => (left < right ? -1 : 1)));
}

const UNREGISTERED_MOVE_FILES = new Set([
  'check-send-offer.ts',
  'claim-and-halt.ts',
  'drop-unkept-grants.ts',
  'log-unkept-grants.ts',
  'move-claims.ts',
  'move-file-holds.ts',
  'move-header.test.ts',
  'move-header.ts',
  'parse-set-header.ts',
  'peers/build-request-components.ts',
  'peers/build-ticket-header.ts',
  'peers/create-idle-body.test.ts',
  'peers/create-idle-body.ts',
  'peers/peer-answer-error.ts',
  'peers/peer-signer.ts',
  'peers/read-bounded-answer.ts',
  'peers/read-peer-miss.ts',
  'peers/read-peer-response.test.ts',
  'peers/read-peer-response.ts',
  'peers/read-peer-stream.test.ts',
  'peers/read-peer-stream.ts',
  'peers/send-to-peer.ts',
  'peers/sign-answer-headers.ts',
  'peers/sign-peer-answer.ts',
  'peers/sign-peer-request.ts',
  'peers/sign-peer-stream.test.ts',
  'peers/sign-peer-stream.ts',
  'read-send-index.ts',
  'read-unkept-reason.ts',
  'remove-staged-imp.test.ts',
  'remove-staged-imp.ts',
  'remove-unused-move-set-holds.ts',
  'require-parsed-header.ts',
  'sets/annotations-schema.ts',
  'sets/artifact-config-schema.ts',
  'sets/artifact-kind-schema.ts',
  'sets/artifact-manifest-schema.ts',
  'sets/artifact-registry-schema.ts',
  'sets/artifact-set-error.ts',
  'sets/build-artifact-index.ts',
  'sets/build-index-text.ts',
  'sets/build-served-blobs.ts',
  'sets/build-stream-gate.test.ts',
  'sets/build-stream-gate.ts',
  'sets/collect-index-artifact-ids.ts',
  'sets/collect-parents-first.test.ts',
  'sets/collect-parents-first.ts',
  'sets/collect-part-files.test.ts',
  'sets/collect-part-files.ts',
  'sets/constants.ts',
  'sets/count-data-bytes.test.ts',
  'sets/count-data-bytes.ts',
  'sets/create-artifact-sets.test.ts',
  'sets/create-artifact-sets.ts',
  'sets/create-fetch-operation.small-fs.test.ts',
  'sets/create-fetch-operation.test.ts',
  'sets/create-fetch-operation.ts',
  'sets/create-fetch-operation.zfs.test.ts',
  'sets/create-fetch-publication.ts',
  'sets/create-local-peer-repository.test.ts',
  'sets/create-local-peer-repository.ts',
  'sets/create-peer-repository.test.ts',
  'sets/create-peer-repository.ts',
  'sets/create-publish-operation.ts',
  'sets/create-registry-repository.test.ts',
  'sets/create-registry-repository.ts',
  'sets/create-set-reads.ts',
  'sets/digest-schema.ts',
  'sets/fetch-params-schema.ts',
  'sets/fetch-plan-schema.test.ts',
  'sets/fetch-plan-schema.ts',
  'sets/is-fetchable-artifact-id.test.ts',
  'sets/is-fetchable-artifact-id.ts',
  'sets/make-room-counter.test.ts',
  'sets/make-room-counter.ts',
  'sets/oci-index-schema.ts',
  'sets/published-entry-schema.ts',
  'sets/put-blob-if-missing.ts',
  'sets/read-document-blob.ts',
  'sets/read-served-blobs.ts',
  'sets/read-set-blobs.ts',
  'sets/receive-fetch-stream.test.ts',
  'sets/receive-fetch-stream.ts',
  'sets/remove-set-holds.ts',
  'sets/remove-set-index.ts',
  'sets/require-history-within.test.ts',
  'sets/require-history-within.ts',
  'sets/require-taken-parts.test.ts',
  'sets/require-taken-parts.ts',
  'sets/require-within-bounds.ts',
  'sets/set-descriptor-schema.ts',
  'sets/set-read-paths.ts',
  'sets/tags-annotation-schema.ts',
  'sets/to-fetch-stage-prefix.ts',
  'sets/to-gated-stream.test.ts',
  'sets/to-gated-stream.ts',
  'sets/to-index-digest.ts',
  'sets/to-kind-parts.ts',
  'sets/to-part-file-name.ts',
  'sets/to-sha256-digest.ts',
  'sets/to-stream-form.test.ts',
  'sets/to-stream-form.ts',
  'sets/to-text-stream.ts',
  'sets/types.ts',
  'sets/upload-result-schema.ts',
  'sets/write-blob-file.test.ts',
  'sets/write-blob-file.ts',
  'sets/write-staged-artifact.ts',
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
  'write-staged-grants.ts',
]);

function probeUnregisteredMoves(root: string): boolean {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });

  return (
    entries.length > 0 &&
    entries.every((entry) => {
      const path = relative(root, join(entry.parentPath, entry.name));

      return entry.isDirectory()
        ? ['peers', 'sets', 'trust'].includes(path)
        : entry.isFile() && UNREGISTERED_MOVE_FILES.has(path);
    })
  );
}
