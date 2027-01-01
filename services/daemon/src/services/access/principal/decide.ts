import {
  ImageRefSchema,
  ScopeSchema,
  formatImpRef,
  hasScope,
  isGrantMatching,
  isImpAllowed,
} from '@impz/api';
import type { AccessGrant, ImpAttributes, Scope } from '@impz/api';
import { match } from 'ts-pattern';
import type { Principal } from '../../../platform/caller/types';
import type { Decision, Target } from '../types';
import { describeExpired } from './describe-expired';
import { toImpOwner } from './to-imp-owner';

interface AccessRequest {
  readonly principal: Principal;
  readonly scope: Scope;
  readonly target: Target;

  // epoch ms; decide() refuses a principal past expiresAt
  readonly now: number;
}

// Pure: every fact it needs is in the request, so it reads no database and no clock.
export function decide(request: Readonly<AccessRequest>): Decision {
  const verdict = pickVerdict(request);

  return verdict.allowed ? verdict : { ...verdict, closest: findClosestGrant(request) };
}

type Allowed = Extract<Decision, { readonly allowed: true }>;

type Refused = Omit<Extract<Decision, { readonly allowed: false }>, 'closest'>;

type Verdict = Allowed | Refused;

// what the target verdicts share: the grants at or above the request's scope, the first of them,
// and how to name the principal
interface Context {
  readonly principal: Readonly<Principal>;
  readonly eligible: readonly AccessGrant[];
  readonly first: AccessGrant;
  readonly who: string;
}

function pickVerdict(request: Readonly<AccessRequest>): Verdict {
  const principal = request.principal;
  const scope = request.scope;
  const target = request.target;
  const now = request.now;
  const who = `${principal.kind} ${principal.display}`;

  if (principal.expiresAt !== null && now >= principal.expiresAt) {
    return refuse(describeExpired(principal), null);
  }

  if (target.on === 'move') {
    return principal.grantable.length > 0
      ? refuse(`${who} may grant secrets, so it may not fork or move an imp`, null)
      : pickMoveVerdict(target, now, who);
  }

  const eligible = principal.grants.filter((grant) => hasScope(grant.scope, scope));
  const [first] = eligible;

  if (first === undefined) {
    return refuse(describeMissingScope(principal, scope, who), 'scope');
  }

  if (target.on === 'grant' && (principal.kind === 'oauth' || principal.kind === 'service')) {
    return refuse(`${who} may not grant or revoke secrets`, null);
  }

  if (target.on === 'imps' && target.forksOrMoves === true && principal.grantable.length > 0) {
    return refuse(`${who} may grant secrets, so it may not fork or move an imp`, null);
  }

  const context: Context = { principal, eligible, first, who };

  return match(target)
    .with({ on: 'any' }, () => allow(first))
    .with({ on: 'host' }, () => pickHostVerdict(context))
    .with({ on: 'imps' }, (imps) => pickImpsVerdict(context, imps))
    .with({ on: 'create' }, (create) => pickCreateVerdict(context, create))
    .with({ on: 'image' }, (image) => pickImageVerdict(context, image))
    .with({ on: 'grant' }, (grant) => pickGrantVerdict(context, grant))
    .exhaustive();
}

function refuse(message: string, reason: Refused['reason']): Refused {
  return { allowed: false, message, reason };
}

type MoveTarget = Extract<Target, { readonly on: 'move' }>;

function pickMoveVerdict(target: Readonly<MoveTarget>, now: number, who: string): Verdict {
  if (target.peer.iss !== target.ticketPeer.iss || target.peer.sub !== target.ticketPeer.sub) {
    return refuse(`${who} is not the peer of this move ticket`, null);
  }

  if (!target.isAllowedNow) {
    return refuse('the move ticket is not in a phase that allows this call', null);
  }

  if (now >= target.expiresAt && !target.survivesExpiry) {
    return refuse('the move ticket has expired', null);
  }

  return allow(null);
}

function allow(by: AccessGrant | null): Allowed {
  return { allowed: true, by };
}

function describeMissingScope(principal: Readonly<Principal>, scope: string, who: string): string {
  const highest = principal.grants.reduce<AccessGrant | null>(
    (best, grant) => (best === null || isRankedAbove(grant, best) ? grant : best),
    null,
  );

  return highest === null
    ? `${who} has no grants; this needs ${scope}`
    : `${who} has scope ${highest.scope}; this needs ${scope}`;
}

const SCOPE_RANK: readonly string[] = ScopeSchema.options;

function isRankedAbove(grant: Readonly<AccessGrant>, other: Readonly<AccessGrant>): boolean {
  return SCOPE_RANK.indexOf(grant.scope) > SCOPE_RANK.indexOf(other.scope);
}

function pickHostVerdict(context: Readonly<Context>): Verdict {
  const grant = context.eligible.find((each) => each.on === 'all');

  return grant === undefined
    ? refuse(`${context.who} is limited to some imps; this call is host-wide`, null)
    : allow(grant);
}

type ImpsTarget = Extract<Target, { readonly on: 'imps' }>;

function pickImpsVerdict(context: Readonly<Context>, target: Readonly<ImpsTarget>): Verdict {
  const grants: AccessGrant[] = [];

  for (const imp of target.imps) {
    const grant = context.eligible.find((each) =>
      isGrantReaching(each, imp, target.becomes, context.principal),
    );

    if (grant === undefined) {
      return refuse(describeUnreached(context, imp, 'touch'), 'imp_out_of_scope');
    }

    grants.push(grant);
  }

  return allow(grants[0] ?? context.first);
}

function isGrantReaching(
  grant: Readonly<AccessGrant>,
  imp: Readonly<ImpAttributes>,
  becomes: Readonly<ImpAttributes> | null,
  principal: Readonly<Principal>,
): boolean {
  return (
    isGrantReachingImp(grant, imp, principal) &&
    (becomes === null || isGrantReachingImp(grant, becomes, principal))
  );
}

// An empty name is no imp's name, so only a grant on everything reaches it.
function isGrantReachingImp(
  grant: Readonly<AccessGrant>,
  imp: Readonly<ImpAttributes>,
  principal: Readonly<Principal>,
): boolean {
  if (imp.name === '') {
    return grant.on === 'all';
  }

  return grant.on === 'self'
    ? principal.impId !== null && imp.id === principal.impId
    : isGrantMatching(grant, imp);
}

function describeUnreached(
  context: Readonly<Context>,
  imp: Readonly<Pick<ImpAttributes, 'project' | 'name'>>,
  verb: string,
): string {
  return imp.name === ''
    ? `${context.who} is limited to some imps, so the call must name the imp`
    : `${context.who} may not ${verb} imp ${formatImpRef(imp)}`;
}

type CreateTarget = Extract<Target, { readonly on: 'create' }>;

function pickCreateVerdict(context: Readonly<Context>, target: Readonly<CreateTarget>): Verdict {
  const created: ImpAttributes = {
    ...target.creates,
    id: '',
    owner: toImpOwner(context.principal),
  };

  const grant = context.eligible.find((each) =>
    isGrantReaching(each, created, null, context.principal),
  );

  return grant === undefined
    ? refuse(describeUnreached(context, created, 'create'), 'imp_out_of_scope')
    : allow(grant);
}

type ImageTarget = Extract<Target, { readonly on: 'image' }>;

// a ref pinned by digest, which names one image for good; a tag can move
const PINNED_REF = /@sha256:[0-9a-f]{64}$/u;

function pickImageVerdict(context: Readonly<Context>, target: Readonly<ImageTarget>): Verdict {
  const eligible = context.eligible;
  const principal = context.principal;
  const who = context.who;
  const everything = eligible.find((grant) => grant.on === 'all');

  if (everything !== undefined) {
    return allow(everything);
  }

  const prefix = principal.imageRefPrefix;
  const name = target.name;
  const ref = target.ref;
  const sourceImp = target.sourceImp;
  const held = target.held;

  if (prefix === null) {
    return refuse(`${who} is limited to some imps; this call is host-wide`, null);
  }

  if (!held) {
    if (ref === null || sourceImp !== null) {
      return refuse(`${who} may add only an image from a ref, not a template`, null);
    }

    if (!ImageRefSchema.safeParse(ref).success) {
      return refuse(`${who} may add only an image from a valid ref`, null);
    }
  }

  const named = eligible.find((grant) => isGrantCoveringImage(grant, name));

  if (named === undefined) {
    return refuse(
      `${who} may not ${held ? 'pin or unpin' : 'add'} image ${name}`,
      'imp_out_of_scope',
    );
  }

  const source =
    sourceImp === null
      ? null
      : eligible.find((grant) => isGrantReaching(grant, sourceImp, null, principal));

  if (sourceImp !== null && source === undefined) {
    return refuse(describeUnreached(context, sourceImp, 'touch'), 'imp_out_of_scope');
  }

  if (ref !== null && !ref.startsWith(prefix)) {
    const what = held ? 'pin or unpin' : 'add';

    return refuse(`${who} may ${what} only images whose ref starts with ${prefix}`, null);
  }

  if (ref !== null && !PINNED_REF.test(ref)) {
    const what = held ? 'pin or unpin' : 'add';

    return refuse(
      `${who} may ${what} only an image ref pinned by digest, such as ${prefix}app@sha256:…`,
      null,
    );
  }

  // `by` is the grant that matched the source imp, when the image is made from one
  return allow(source ?? named);
}

// An image has a name and no project, owner or labels, so only `names` can reach it.
function isGrantCoveringImage(grant: Readonly<AccessGrant>, name: string): boolean {
  if (grant.on === 'all') {
    return true;
  }

  if (grant.on === 'self' || name === '') {
    return false;
  }

  const selector = grant.on;

  return (
    selector.names !== undefined &&
    selector.owners === undefined &&
    selector.labels === undefined &&
    (selector.projects === undefined || selector.projects.includes('-')) &&
    isImpAllowed(selector.names, name)
  );
}

type GrantTarget = Extract<Target, { readonly on: 'grant' }>;

function pickGrantVerdict(context: Readonly<Context>, target: Readonly<GrantTarget>): Verdict {
  const verdict = pickImpsVerdict(context, { on: 'imps', imps: target.imps, becomes: null });
  const entry = context.principal.grantable.find((each) => each.name === target.secret.name);

  if (
    !verdict.allowed ||
    context.eligible.some((grant) => grant.on === 'all') ||
    entry?.generation === target.secret.generation
  ) {
    return verdict;
  }

  return refuse(
    `${context.who} may not grant or revoke secret ${target.secret.name}`,
    'not_grantable',
  );
}

// The grant that reaches the most of the request's target, ignoring scope; among those, the one
// with the highest scope.
function findClosestGrant(request: Readonly<AccessRequest>): AccessGrant | null {
  const principal = request.principal;
  const target = request.target;
  let closest: AccessGrant | null = null;
  let closestCount = 0;

  for (const grant of principal.grants) {
    const count = countReached(grant, target, principal);

    if (
      count > closestCount ||
      (count > 0 && closest !== null && count === closestCount && isRankedAbove(grant, closest))
    ) {
      closest = grant;
      closestCount = count;
    }
  }

  return closest;
}

function countReached(
  grant: Readonly<AccessGrant>,
  target: Readonly<Target>,
  principal: Readonly<Principal>,
): number {
  return match(target)
    .with({ on: 'any' }, () => 1)
    .with({ on: 'host' }, () => (grant.on === 'all' ? 1 : 0))
    .with({ on: 'imps' }, (imps) => countReachedImps(grant, imps.imps, imps.becomes, principal))
    .with({ on: 'grant' }, (each) => countReachedImps(grant, each.imps, null, principal))
    .with({ on: 'create' }, (create) => {
      const created: ImpAttributes = { ...create.creates, id: '', owner: toImpOwner(principal) };

      return isGrantReaching(grant, created, null, principal) ? 1 : 0;
    })
    .with({ on: 'image' }, (image) =>
      (
        image.sourceImp === null
          ? isGrantCoveringImage(grant, image.name)
          : isGrantReaching(grant, image.sourceImp, null, principal)
      )
        ? 1
        : 0,
    )
    .with({ on: 'move' }, () => 0)
    .exhaustive();
}

function countReachedImps(
  grant: Readonly<AccessGrant>,
  imps: readonly ImpAttributes[],
  becomes: Readonly<ImpAttributes> | null,
  principal: Readonly<Principal>,
): number {
  return imps.filter((imp) => isGrantReaching(grant, imp, becomes, principal)).length;
}
