import type { ImpAttributes } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type {
  AnyCall,
  GrantCall,
  HostCall,
  ImageCall,
  Call as ImpCall,
  PartAccess,
  SecretRef,
} from '../../api/types';
import { buildRefused } from '../../core/tables/refused';
import type { ImpID, Trx } from '../../core/tables/types';
import type { Check } from '../../core/write-imp/ask';
import type { Principal } from '../../platform/caller/types';
import type { LiveGuard } from '../../platform/db/types';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { buildCallerAccess } from './build-caller-access';
import { buildImpsTarget } from './build-imps-target';
import { findField } from './find-field';
import { makeCredentialCheck } from './make-credential-check';
import { pickHiddenRefusal } from './pick-hidden-refusal';
import { requireAllowed } from './principal/require-allowed';
import { readCreateTarget } from './read-create-target';
import { readBecomes } from './read-placement';
import type { CallAccessRequest, ResolvedImps, Target } from './types';

interface AuthorizedCall extends Omit<CallAccessRequest, 'onClaimedImp'> {
  readonly principal: Readonly<Principal>;
  readonly resolved: ResolvedImps;
  readonly readCredential: PartAccess['readCredential'];
  readonly readLive: LiveGuard;
  readonly recordImp: HostCall['recordImp'];
  readonly recordDetail: ImageCall['recordDetail'];
  readonly now: () => number;
}

export function buildCheckedCall(
  options: AuthorizedCall,
  common: AnyCall,
): HostCall | ImpCall | GrantCall | ImageCall {
  const access = options.access;
  const resolved = options.resolved;
  const input = options.input;

  invariant(access, 'Missing procedure access.');

  const check = makeCredentialCheck({
    principal: options.principal,
    scope: access.scope,
    readCredential: options.readCredential,
    now: options.now,
  });

  if (access.on === 'host' || access.on === 'any' || access.on === 'create') {
    const on = access.on;
    const readTarget = (): Target => (on === 'create' ? readCreateTarget(input, null) : { on });

    return {
      ...common,
      by: (trx: Trx) => check(trx, readTarget()),
      recordImp: options.recordImp,
      recordDetail: options.recordDetail,
      readCaller: async () => {
        const live = await options.readLive();

        requireAllowed(live, access.scope, readTarget());

        return {
          caller: {
            ...common.caller,
            principal: live.principal,
            access: buildCallerAccess(live.principal),
          },
          nowMs: live.nowMs,
        };
      },
    };
  }

  if (access.on === 'image') {
    const by: ImageCall['by'] = (trx, ask, held) =>
      check(trx, {
        on: 'image',
        name: ask.name,
        ref: ask.does === 'pin' ? (held?.ref ?? null) : ask.ref,
        held: ask.does === 'pin',
        sourceImp: null,
      });

    const source = resolved['imp'];

    return {
      ...common,
      by,
      source:
        source === undefined
          ? null
          : { id: toTagged<ImpID>(source.id), name: source.name, project: source.project },
      recordDetail: options.recordDetail,
    };
  }

  const [field] = access.fields;

  invariant(field !== undefined && field !== '', `Expected a target for ${options.procedure}`);

  const row = resolved[field];
  const name = findField(input, field) ?? '';

  if (row === undefined) {
    throw buildNotFoundError('imp', name);
  }

  const impID = toTagged<ImpID>(row.id);
  const identity = { id: impID, name: row.name, project: row.project };

  const checkImp =
    (secret?: SecretRef): Check =>
    async (trx, imp) => {
      if (imp.id !== impID) {
        return buildRefused('NOT_FOUND', 'The imp no longer exists.', { kind: 'imp', name });
      }

      const attributes: ImpAttributes = {
        id: imp.id,
        name: imp.name,
        labels: imp.labels,
        project: imp.project,
        owner: imp.owner,
      };

      const target: Target =
        secret === undefined
          ? buildImpsTarget(
              [attributes],
              access.on === 'imp' && access.isCopied === true,
              readBecomes(options.procedure, input, [attributes]),
            )
          : { on: 'grant', imps: [attributes], secret };

      const refused = await check(trx, target, name);

      return imp.claim?.isHidden === true
        ? pickHiddenRefusal(imp.claim, { scope: access.scope, reference: name, refused })
        : refused;
    };

  const by = checkImp();

  if (access.on === 'grant') {
    const expected = findField(input, access.secretField);

    return {
      ...common,
      impID,
      imp: identity,
      by,
      byGrant: {
        imp: by,
        secret: (secret) =>
          secret.name === expected
            ? checkImp(secret)
            : () =>
                Promise.resolve(buildRefused('FORBIDDEN', 'The grant names a different secret.')),
      },
    };
  }

  return { ...common, impID, imp: identity, by };
}
