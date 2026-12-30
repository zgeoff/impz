import { formatHostLabel, formatServiceLabel } from '@impz/api';
import { readOpenOperations } from '@impz/durable';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { appendImpChange } from '../../platform/db/append-imp-change';
import { captureImpBefore } from '../../platform/db/observe-imp-writes';
import { readAddressRefusal } from '../../platform/db/read-address-refusal';
import { readOpenRemovals } from '../../platform/db/read-open-removals';
import { ClaimViewSchema, toClaimKey } from '../../platform/db/to-imp-claim';
import { checkStoredClaim } from '../claims/check-stored-claim';
import type { createClaims } from '../claims/create-claims';
import type { Transaction, Transactions } from '../tables/create-transactions';
import { buildRefused } from '../tables/refused';
import type { ImpID, Trx } from '../tables/types';
import { isHeldRecord } from '../turns/is-held-record';
import type { HeldRecord } from '../turns/types';
import type { Ask } from './ask';
import type { Claim } from './claim';
import type { Imp, ImpChange, WritableImp } from './imp';
import type { ImpWriter } from './imp-writer';
import { readCoreImp } from './read-core-imp';
import type { Activity } from './read-core-imp';

type Changes = ImpChange & { readonly claim?: Claim | null };

const ALLOWED: Record<keyof Changes, true> = {
  name: true,
  project: true,
  owner: true,
  labels: true,
  cpuLimit: true,
  cpuWeight: true,
  httpPort: true,
  servicePorts: true,
  lastActiveAtMs: true,
  awakeUntilMs: true,
  claim: true,
};

export function createImpWriter(
  transactions: Transactions,
  activity: Activity,
  reserved: ReadonlySet<string>,
  deps: Pick<ReturnType<typeof createClaims>, 'requireToken'> & {
    readonly record: (current: Transaction, before: Imp, after: Imp) => Promise<void>;
  },
): ImpWriter & {
  readonly writeServicePorts: (
    trx: Trx,
    imp: WritableImp,
    ports: Imp['servicePorts'],
  ) => Promise<WritableImp | ReturnType<typeof buildRefused>>;
} {
  const writeImp = (trx: Trx, request: Ask | WritableImp, input: Changes, held?: HeldRecord) => {
    const authorization =
      'by' in request
        ? { ask: { id: request.id, by: request.by, token: request.token } }
        : { proof: request };

    const proto: unknown = Object.getPrototypeOf(input);

    invariant(proto === null || proto === Object.prototype, 'Expected a plain settings change.');

    const change = structuredClone(input);

    return transactions.write(trx, async (active) => {
      const ask = authorization.ask;
      const id = ask === undefined ? active.requireProof(authorization.proof) : ask.id;

      invariant(
        held === undefined || (held.id === id && isHeldRecord(held)),
        'Claiming requires the active imp turn.',
      );

      for (const key of Reflect.ownKeys(change)) {
        invariant(
          Object.hasOwn(ALLOWED, key) && Reflect.get(change, key) !== undefined,
          'An imp setting cannot change this field.',
        );
      }

      const isProofOnly = Object.keys(change).length === 0;

      const current = await readCoreImp(active.db, id, activity);

      if (current === null) {
        return buildRefused('NOT_FOUND', 'The imp no longer exists.');
      }

      const imp = current.imp;
      const row = current.row;

      if (ask !== undefined) {
        const refusal = checkStoredClaim(row.claim, ask.token, 'write');

        if (refusal !== null) {
          return refusal;
        }

        if (ask.by !== 'impd') {
          const denied = await ask.by(trx, structuredClone(imp));

          if (denied !== null) {
            return denied;
          }
        }
      }

      if (isProofOnly) {
        return active.issue(imp);
      }

      const mark = change.claim;
      let claim;

      if (mark !== undefined) {
        invariant(
          held !== undefined || ask?.token !== undefined,
          'Changing a claim requires its current token.',
        );

        const removals = await readOpenRemovals(active.db);

        if (removals.some((removal) => removal.targetId === id)) {
          return buildRefused('BUSY', 'Wait for the removal to finish.');
        }

        if (mark !== null) {
          const owner = deps.requireToken(mark.token);
          const previous = toClaimKey(row.claim);

          invariant(
            previous === null || owner.feature === previous.feature,
            'Only the current owner can replace a claim.',
          );

          claim = { ...owner, ...ClaimViewSchema.parse(mark) };
        }
      }

      if (mark?.ownerMay === 'remove' && (imp.vmID !== null || imp.state === 'running')) {
        return buildRefused('VM_ALIVE', 'Stop the imp before handing it over.');
      }

      const restrictsToRemoval = mark?.ownerMay === 'remove';

      if (restrictsToRemoval) {
        const open = await readOpenOperations(active.db);

        if (open.some((work) => work.targetId === id)) {
          return buildRefused('BUSY', 'Wait for the imp’s work to finish before handing it over.');
        }
      }

      if (
        change.name !== undefined ||
        change.project !== undefined ||
        change.servicePorts !== undefined
      ) {
        const wanted = {
          id,
          name: change.name ?? imp.name,
          project: change.project === undefined ? imp.project : change.project,
          servicePorts: change.servicePorts ?? imp.servicePorts,
        };

        if (
          reserved.has(formatHostLabel(wanted)) ||
          Object.keys(wanted.servicePorts).some((name) =>
            reserved.has(formatServiceLabel(wanted, name)),
          )
        ) {
          return buildRefused(
            'NAME_RESERVED',
            'This address is reserved. Choose another imp or service name.',
          );
        }

        const refusal = await readAddressRefusal(active.db, wanted);

        if (refusal !== null) {
          if (refusal.kind !== 'taken') {
            return buildRefused(
              'BAD_REQUEST',
              'The service address is invalid. Choose a shorter name.',
            );
          }

          const holder = refusal.holder.id;

          return buildRefused(
            'CONFLICT',
            'This address is already in use. Choose another imp or service name.',
            { impIDs: holder === undefined ? [] : [holder] },
          );
        }
      }

      await captureImpBefore(active.db, id);

      if (restrictsToRemoval && held === undefined && activity.isBusy(id)) {
        return buildRefused('BUSY', 'Wait for the imp’s turn to finish before handing it over.');
      }

      active.markMutation();

      await active.db
        .updateTable('imps')
        .set({
          ...(change.name !== undefined && { name: change.name }),
          ...(change.project !== undefined && { project: change.project }),
          ...(change.labels !== undefined && { labels: JSON.stringify(change.labels) }),
          ...(change.owner !== undefined && {
            owner_iss: change.owner?.iss ?? null,
            owner_sub: change.owner?.sub ?? null,
          }),
          ...(change.httpPort !== undefined && { http_port: change.httpPort }),
          ...(change.servicePorts !== undefined && {
            service_ports: JSON.stringify(change.servicePorts),
          }),
          ...(change.cpuLimit !== undefined && { cpu_limit: change.cpuLimit }),
          ...(change.cpuWeight !== undefined && { cpu_weight: change.cpuWeight }),
          ...(change.lastActiveAtMs !== undefined && {
            last_active_at: Math.max(change.lastActiveAtMs, imp.lastActiveAtMs),
          }),
          ...(change.awakeUntilMs !== undefined && {
            hold_until:
              change.awakeUntilMs === null
                ? null
                : Math.min(change.awakeUntilMs, 8_640_000_000_000_000),
          }),
          ...(mark !== undefined && {
            claim_feature: claim?.feature ?? null,
            claim_key: claim?.key ?? null,
            claim_owner_may: claim?.ownerMay ?? null,
            claim_hidden: claim === undefined ? null : Number(claim.isHidden),
            claim_refusal: claim === undefined ? null : JSON.stringify(claim.refusal),
          }),
        })
        .where('id', '=', id)
        .executeTakeFirstOrThrow();

      if (mark !== undefined) {
        active.revoke(id);
      }

      const after = await readCoreImp(active.db, id, activity);

      invariant(after, 'Expected the updated imp.');

      if (Object.keys(change).some((key) => key !== 'lastActiveAtMs' && key !== 'awakeUntilMs')) {
        const previous = formatHostLabel(imp);
        const wasHidden = row.claim?.isHidden === true;
        const isHidden = after.row.claim?.isHidden === true;

        await appendImpChange(active.db, active.atMs, after.row, {
          reason: 'updated',
          ...(previous !== formatHostLabel(after.imp) && { fromHostLabel: previous }),
          ...(wasHidden !== isHidden && { claimVisibility: { before: wasHidden ? null : row } }),
        });

        await deps.record(active, imp, after.imp);
      }

      return active.issue(after.imp);
    });
  };

  return {
    writeImp: (trx, ask, change) => {
      invariant(
        !Object.hasOwn(change, 'servicePorts'),
        'Service ports require the guest-services writer.',
      );

      return writeImp(trx, ask, change);
    },
    writeServicePorts: (trx, imp, servicePorts) => writeImp(trx, imp, { servicePorts }),
    claimImp: (trx, held, by, claim) =>
      writeImp(trx, { id: toTagged<ImpID>(held.id), by }, { claim }, held),
  };
}
