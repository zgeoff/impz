import type { Operation as ApiOperation } from '@impz/api';
import { readOperation, waitForChange } from '@impz/durable';
import type { Operation, OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import { toCreateAnswer } from '../api/to-create-answer';
import type { LiveCredential } from '../api/types';
import { toCreateParams } from '../core/create/to-create-params';
import { toVisibleCreate } from '../core/create/to-visible-create';
import type { CheckCreate, ImpCreation, StartedCreate } from '../core/create/types';
import { parseOperationPrincipal } from '../core/events/parse-operation-principal';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { buildStoppingError } from '../platform/errors/build-not-found-error';
import { buildRetryConflictError } from '../platform/errors/build-retry-conflict-error';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { isOperationVisible } from '../services/access/principal/is-operation-visible';
import { toImpOwner } from '../services/access/principal/to-imp-owner';
import { requireCreateAccess } from '../services/access/require-create-access';
import type { NetworkService } from '../services/network-policy/network-service';
import type { ImageService } from './create-image-service';
import type { ImpsAPIDeps } from './create-parts';
import { requireAccepted } from './require-accepted';
import type { WiredImpViews } from './wire-imp-views';

type CreateImp = ImpsAPIDeps['commands']['createImp'];

type CallerImage = Awaited<ReturnType<ImageService['resolveCallerImage']>>;

type UncheckedField = 'retryKey' | 'waitSeconds' | 'image' | 'backup';

// what the caller asked for, with the image that it names and the access that it needs
interface CheckedInput extends Omit<Parameters<CreateImp>[0], UncheckedField> {
  readonly image: CallerImage;
  readonly isBackedUp: boolean | undefined;
  readonly owner: ReturnType<typeof toImpOwner>;
  readonly checkCreate: CheckCreate;
}

interface CreateReads {
  readonly db: ImpDatabase;
  readonly operations: Pick<OperationRunner<ImpTransaction>, 'readParked'>;
}

export interface CallerCreateDeps extends CreateReads {
  readonly now: () => number;
  readonly stopping: AbortSignal;
  readonly creates: Pick<ImpCreation<CheckedInput>, 'startCreate'>;
  readonly images: Pick<ImageService, 'resolveCallerImage' | 'requireImageFiles'>;
  readonly networks: Pick<NetworkService, 'checkNetworks'>;
  readonly toSeenImp: WiredImpViews['toSeenImp'];
}

type CallerCreateRequest = Parameters<CallerCreateDeps['creates']['startCreate']>[0];

interface FoundImage {
  image: CallerImage | null;
}

export function makeCallerCreate(deps: CallerCreateDeps): CreateImp {
  // Reads the end from the operation, so a repeated call gets the end that the first one got
  const waitForMade = async (operationID: string) => {
    const made = await waitForCreateEnd(deps, operationID, deps.stopping);

    return made === null || isRefused(made) ? made : deps.toSeenImp(made);
  };

  return async (asked, call) => {
    const principal = call.caller.principal;
    const asking: LiveCredential = { principal, nowMs: deps.now() };
    const { retryKey, waitSeconds: _, ...params } = asked;
    const { networks, backup, ...input } = params;

    const requireAccess = (
      queries: ImpQueries,
      live: LiveCredential,
      image: CallerImage | null,
    ): Promise<void> => requireCreateAccess(queries, { input: params, image, live });

    await requireAccess(deps.db, asking, null);

    // the image that the create goes by, once it is found
    const found: FoundImage = { image: null };

    const request: CallerCreateRequest = {
      params: toCreateParams(params),
      principal: principal.id,
      retryKey: retryKey ?? null,
      readInput: async () => {
        // the check and the create share this record, so an alias that moves between them cannot
        // bypass the check
        const image = await deps.images.resolveCallerImage(input.image);

        found.image = image;

        await requireAccess(deps.db, asking, image);

        await deps.images.requireImageFiles(image);

        const noNetwork = await deps.networks.checkNetworks(networks ?? []);

        requireAccepted(noNetwork);

        return {
          ...input,
          image,
          networks,
          isBackedUp: backup,
          owner: toImpOwner(principal),
          checkCreate: async (queries) => {
            const live = await requireLiveCredential(queries, principal, deps.now());

            await requireAccess(queries, live, image);
          },
        };
      },
    };

    // Runs the create once more when its image was replaced after it was found. An image that went
    // for good is NOT_FOUND.
    const startFromCurrentImage = async (): Promise<StartedCreate> => {
      try {
        return await deps.creates.startCreate(request);
      } catch (error) {
        if (found.image === null) {
          throw error;
        }

        const current = await deps.images.resolveCallerImage(input.image);

        if (current.id === found.image.id) {
          throw error;
        }

        return deps.creates.startCreate(request);
      }
    };

    const started = await startFromCurrentImage();
    const operation = await readCreate(deps.db, started.operationId);

    // a retry may come after the caller lost its access, so its imp is read after this check
    const live = started.isRetry ? await call.readCaller() : null;

    const made = await readTarget(deps.db, operation);

    if (live !== null) {
      const sight = {
        imp: made === null ? null : toImpAttributes(made),
        startedBy: parseOperationPrincipal(operation.principal),
      };

      // the imp may have moved to where the caller cannot see it
      if (!isOperationVisible({ principal: live.caller.principal, nowMs: live.nowMs }, sight)) {
        throw buildRetryConflictError(retryKey ?? '');
      }
    }

    invariant(operation.targetId !== null, 'a create names its imp');

    return {
      impID: operation.targetId,
      operationID: operation.id,
      isOver: hasEnded(showCreate(deps, operation)),
      ended: waitForMade(operation.id),
      imp: made,
    };
  };
}

// The imp that a create made, or how else it ended, in the words of its operation. Null once the
// imp is gone.
async function waitForCreateEnd(
  deps: CreateReads,
  operationID: string,
  stopping: AbortSignal,
): Promise<ImpRecord | Refused | null> {
  const operation = await waitForChange(deps.db.log.changes, {
    read: () => readCreate(deps.db, operationID),
    isChanged: (current) => hasEnded(showCreate(deps, current)),
    signal: stopping,
  });

  const shown = showCreate(deps, operation);

  // impd goes on with the create at its next start
  if (!hasEnded(shown)) {
    throw buildStoppingError();
  }

  if (shown.state === 'succeeded') {
    return readTarget(deps.db, operation);
  }

  invariant(shown.error !== null, `create ${operationID} ended with no imp and no reason`);

  const code = shown.state === 'cancelled' ? 'CANCELLED' : shown.error.code;

  return buildRefused(code, shown.error.message);
}

async function readCreate(db: ImpDatabase, operationID: string): Promise<Operation> {
  const operation = await readOperation(db, operationID);

  invariant(operation !== null, `operation ${operationID} went as soon as it was queued`);

  return operation;
}

// a parked create goes no further until somebody helps it
function hasEnded(shown: Pick<ApiOperation, 'state'>): boolean {
  return shown.state !== 'queued' && shown.state !== 'running';
}

// the create as a read of its operation shows it
function showCreate(deps: CreateReads, operation: Operation): ApiOperation {
  return toCreateAnswer({
    operation,
    visible: toVisibleCreate(operation),
    parked: deps.operations.readParked(operation.id),
  });
}

async function readTarget(db: ImpDatabase, create: Operation): Promise<ImpRecord | null> {
  const imp = create.targetId === null ? undefined : await readImpById(db, create.targetId);

  return imp ?? null;
}
