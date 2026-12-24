import invariant from 'tiny-invariant';
import * as z from 'zod';
import { buildImpClashError } from '../../imps/imps/build-imp-clash-error';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { Imps as ImpService } from '../../imps/imps/imp-service';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { ImpClashError } from '../../platform/db/imp-clash-error';
import { writeCarriedBootRows } from '../../platform/db/list-cold-boots';
import type { ImpDatabase } from '../../platform/db/open-database';
import { RefusalSchema, writeImpClaim } from '../../platform/db/read-imp-claim';
import type { ImpClaimRecord } from '../../platform/db/read-imp-claim';
import { requireFreeHostLabel } from '../../platform/db/require-free-host-label';
import {
  readImpCreateKey,
  removeImpCreateKey,
  writeImpCreateEnd,
  writeImpCreateKey,
} from '../../platform/db/write-imp-create-key';
import { ArtifactCreateParamsSchema } from '../../vm/storage/artifacts/artifact-create-params-schema';
import { isArtifactHolder } from '../../vm/storage/artifacts/is-artifact-holder';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { buildRefused } from '../build-refused';
import { isRefused } from '../is-refused';
import { toCoreImpID } from '../to-core-imp-id';
import type {
  Claim,
  Files,
  Held,
  Imps,
  Left,
  NewImp,
  Refused,
  RetriedImp,
  StoredPart,
  Trx,
} from '../types';
import { buildWritableImp } from './build-writable-imp';
import { catchRefusal } from './catch-refusal';
import { checkClaim } from './check-claim';
import type { createCopies } from './create-copies';
import { getOpenTrx } from './create-transactions';
import type { Transactions } from './create-transactions';
import { readCoreImp } from './read-core-imp';
import { parseClaimToken } from './to-claim-token';

const MIB = 1024 ** 2;

export interface CoreImpsDeps {
  readonly db: ImpDatabase;
  readonly imps: Pick<
    ImpService,
    'lockClaimedImpId' | 'haltImp' | 'removeHeldImp' | 'createImp' | 'requireUnleased'
  >;
  readonly storage: Pick<StorageBackend, 'createImpDisk'>;
  readonly artifacts: Pick<ArtifactService, 'createArtifact'>;
  readonly now: () => number;
}

interface CoreImpsParts {
  readonly transactions: Transactions;
  readonly files: Files;
  readonly copies: ReturnType<typeof createCopies>;
  readonly collectParts: () => readonly StoredPart[];
}

export function createImps(deps: Readonly<CoreImpsDeps>, parts: Readonly<CoreImpsParts>): Imps {
  const transactions = parts.transactions;
  const transact = transactions.transact;

  const withImp: Imps['withImp'] = (ask, work) =>
    transactions.runTurn(() =>
      catchRefusal(() =>
        deps.imps.lockClaimedImpId(ask.id, async (locked) => {
          const imp = await transact((trx) => writeImp(trx, ask, {}));

          if (isRefused(imp)) {
            return imp;
          }

          invariant(locked, 'the lock found no imp and the transaction did');

          const held = await readHeld(ask, locked);

          return work(held);
        }),
      ),
    );

  const readHeld = async (
    ask: Parameters<Imps['withImp']>[0],
    locked: LockedImp,
  ): Promise<Held> => {
    const readCurrent = async () => {
      const found = await readCoreImp(deps.db, ask.id);

      invariant(found, 'a held imp went');

      return found.imp;
    };

    const current = { locked, imp: await readCurrent() };

    return {
      get imp() {
        return current.imp;
      },
      claim: async (trx, claim) => {
        const claimed = await writeImp(trx, ask, { claim });

        if (!isRefused(claimed)) {
          current.imp = claimed;
        }

        return claimed;
      },
      stop: () =>
        catchRefusal(async () => {
          if (current.imp.state === 'stopped') {
            return current.imp;
          }

          await deps.imps.requireUnleased(current.locked, false);

          current.locked = await deps.imps.haltImp(current.locked);
          current.imp = await readCurrent();

          return current.imp.state === 'stopped'
            ? current.imp
            : buildRefused('CONFLICT', `${current.imp.name} didn't stop`);
        }),
      capture: (request) =>
        catchRefusal(async () => {
          invariant(isArtifactHolder(request.holder), 'a holder that no feature built');

          const created = await deps.artifacts.createArtifact({
            kind: ArtifactCreateParamsSchema.shape.kind.parse(request.kind),
            origin: { impId: ask.id },
            source: { kind: 'imp-disk', impId: ask.id },
            meta: { diskBytes: current.imp.diskBytes },
            holder: request.holder,
          });

          if (created.kind === 'refused') {
            return buildRefused('CONFLICT', `the disk can't be copied: ${created.refusal.code}`);
          }

          const [files] = await parts.files.listFiles({ ids: [created.artifact.id] });

          invariant(files, 'the captured files are gone');

          return files;
        }),
      remove: () =>
        catchRefusal(async () => {
          await deps.imps.removeHeldImp(current.locked);

          return null;
        }),
    };
  };

  // what a create that was cut left behind: the imp, and then its key
  const removeCutCreate = async (id: string, retry: RetriedImp['retry']): Promise<void> => {
    await deps.imps.lockClaimedImpId(id, async (locked) => {
      if (locked !== undefined) {
        await deps.imps.removeHeldImp(locked);
      }
    });

    await transact(async (trx) => {
      await removeImpCreateKey(getOpenTrx(trx).db, retry);

      return null;
    });
  };

  const writeCreated = async (
    trx: Trx,
    input: NewImp,
    retry: RetriedImp['retry'],
  ): Promise<Refused | Left[]> => {
    const db = getOpenTrx(trx).db;

    if (input.claim !== undefined) {
      await writeImpClaim(db, input.id, toClaimRecord(input.claim));
    }

    await writeCarriedBootRows(db, input.id, input.copy.definition.coldBoots, deps.now());

    const found = await readCoreImp(db, input.id);

    invariant(found, 'the imp was inserted in this transaction');

    const writable = buildWritableImp(trx, found.imp);
    const left = [...input.copy.left];
    const known = parts.collectParts();

    for (const each of input.copy.parts) {
      const part = known.find((one) => one.name === each.part);

      const written = await part?.write(trx, writable, each.value);

      if (isRefused(written)) {
        return written;
      }

      left.push(...(written ?? []));
    }

    await writeImpCreateKey(db, {
      caller: retry.caller,
      key: retry.key,
      request: JSON.stringify(retry.request),
      impId: input.id,
      left: JSON.stringify(left),
    });

    return left;
  };

  return {
    ...parts.copies,
    readImp: async (id, trx) => {
      if (trx === undefined) {
        transactions.requireOutsideTrx();
      }

      const db = trx === undefined ? deps.db : getOpenTrx(trx).db;

      const found = await readCoreImp(db, id);

      return found?.imp ?? null;
    },
    writeImp,
    withImp,
    createImp: (input) =>
      transactions.runTurn(() =>
        catchRefusal(async () => {
          const retry = input.retry;

          const before = await readImpCreateKey(deps.db, retry);

          if (before !== null && before.request !== JSON.stringify(retry.request)) {
            return buildRefused('CONFLICT', 'this key was used for another create');
          }

          if (before?.isEnded === true) {
            return { id: toCoreImpID(before.impId), left: parseLeft(before.left) };
          }

          if (before !== null) {
            await removeCutCreate(before.impId, retry);
          }

          const made = await input.resolve();

          if (isRefused(made)) {
            return made;
          }

          const definition = made.copy.definition;
          const outcome: { left: readonly Left[] } = { left: [] };

          await deps.imps.createImp({
            id: made.id,
            name: definition.name,
            project: definition.project,
            labels: definition.labels,
            owner: definition.owner,
            image: {
              kind: 'absent',
              name: definition.imageName,
              digest: definition.imageDigest,
              arch: readHostGuestArch(),
            },
            vcpus: definition.vcpus,
            memoryMib: definition.memoryMib,
            maxMemoryMib: definition.maxMemoryMib,
            cpuLimit: definition.cpuLimit,
            cpuWeight: definition.cpuWeight,
            diskMib: definition.diskBytes / MIB,
            httpPort: definition.httpPort,
            servicePorts: definition.servicePorts,
            isBackedUp: definition.isBackedUp,
            isIdentityResetPending: definition.needsNewIdentity,
            isDiskGrowPending: definition.needsDiskGrow,
            start: false,
            holdArtifactIds: [made.files],
            prepareDisk: (id) =>
              deps.storage.createImpDisk(id, { kind: 'artifact', key: made.files }),
            onInserted: (transaction) =>
              transactions.runAdopted(transaction, deps.now(), async (trx) => {
                const left = await writeCreated(trx, made, retry);

                if (isRefused(left)) {
                  return left;
                }

                outcome.left = left;

                return null;
              }),
          });

          await transact(async (trx) => {
            await writeImpCreateEnd(getOpenTrx(trx).db, retry, deps.now());

            return null;
          });

          return { id: made.id, left: outcome.left };
        }),
      ),
    readNameClash: (wanted) =>
      catchRefusal(async () => {
        try {
          await requireFreeHostLabel(deps.db, wanted);
        } catch (error) {
          throw error instanceof ImpClashError
            ? buildImpClashError(error, wanted.project, wanted.name)
            : error;
        }

        return null;
      }),
  };
}

function writeImp(
  ...[trx, ask, change]: Parameters<Imps['writeImp']>
): ReturnType<Imps['writeImp']> {
  return catchRefusal(async () => {
    const db = getOpenTrx(trx).db;

    const found = await readCoreImp(db, ask.id);

    if (found === null) {
      return buildRefused('NOT_FOUND', `imp ${ask.id} not found`);
    }

    const refused =
      checkClaim(found.claim, ask.token) ??
      (ask.by === 'impd' ? null : await ask.by(trx, found.imp));

    if (refused !== null) {
      return refused;
    }

    if (change.claim === undefined) {
      return buildWritableImp(trx, found.imp);
    }

    if (found.claim?.ownerMay === 'remove') {
      return buildRefused('CONFLICT', `${found.imp.name} can only be removed`);
    }

    if (change.claim?.ownerMay === 'remove' && found.hasVm) {
      return buildRefused('CONFLICT', `${found.imp.name} still has a VM`);
    }

    const next = change.claim === null ? null : toClaimRecord(change.claim);

    await writeImpClaim(db, ask.id, next);

    const changed = await readCoreImp(db, ask.id);

    invariant(changed, 'the imp went inside its own transaction');

    return buildWritableImp(trx, changed.imp);
  });
}

function toClaimRecord(claim: Claim): ImpClaimRecord {
  const token = parseClaimToken(claim.token);

  return {
    feature: token.feature,
    key: token.key,
    refusal: RefusalSchema.parse(claim.refusal),
    ownerMay: claim.ownerMay,
    isHidden: claim.isHidden,
  };
}

const LeftListSchema = z.array(z.object({ what: z.string(), why: z.string() }));

function parseLeft(json: string): Left[] {
  return LeftListSchema.parse(JSON.parse(json));
}
