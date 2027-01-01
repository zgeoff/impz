import { readOperation } from '@impz/durable';
import type { OperationRunner } from '@impz/durable';
import invariant from 'tiny-invariant';
import { toCreateAnswer } from '../api/to-create-answer';
import type { LiveCredential } from '../api/types';
import { toCreateParams } from '../core/create/to-create-params';
import { toVisibleCreate } from '../core/create/to-visible-create';
import type { CheckCreate, ImpCreation } from '../core/create/types';
import { parseOperationPrincipal } from '../core/events/parse-operation-principal';
import { readImpById } from '../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { buildRetryConflictError } from '../platform/errors/build-retry-conflict-error';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { isOperationVisible } from '../services/access/principal/is-operation-visible';
import { toImpOwner } from '../services/access/principal/to-imp-owner';
import { requireCreateAccess } from '../services/access/require-create-access';
import type { NetworkService } from '../services/network-policy/network-service';
import type { ImageService } from './create-image-service';
import type { ImpsAPIDeps } from './create-parts';
import { requireAccepted } from './require-accepted';

type CreateImp = ImpsAPIDeps['commands']['createImp'];

type CallerImage = Awaited<ReturnType<ImageService['resolveCallerImage']>>;

// what the caller asked for, with the image that it names and the access that it needs
interface CheckedInput extends Omit<Parameters<CreateImp>[0], 'retryKey' | 'image' | 'backup'> {
  readonly image: CallerImage;
  readonly isBackedUp: boolean | undefined;
  readonly owner: ReturnType<typeof toImpOwner>;
  readonly checkCreate: CheckCreate;
}

export interface CallerCreateDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly creates: Pick<ImpCreation<CheckedInput>, 'startCreate'>;
  readonly operations: Pick<OperationRunner<ImpTransaction>, 'readParked'>;
  readonly images: Pick<ImageService, 'resolveCallerImage' | 'requireImageFiles'>;
  readonly networks: Pick<NetworkService, 'checkNetworks'>;
}

export function makeCallerCreate(deps: CallerCreateDeps): CreateImp {
  return async (asked, call) => {
    const principal = call.caller.principal;
    const asking: LiveCredential = { principal, nowMs: deps.now() };
    const { retryKey, ...params } = asked;
    const { networks, backup, ...input } = params;

    const requireAccess = (
      queries: ImpQueries,
      live: LiveCredential,
      image: CallerImage | null,
    ): Promise<void> => requireCreateAccess(queries, { input: params, image, live });

    await requireAccess(deps.db, asking, null);

    const started = await deps.creates.startCreate({
      params: toCreateParams(params),
      principal: principal.id,
      retryKey: retryKey ?? null,
      readInput: async () => {
        // the check and the create share this record, so an alias that moves between them cannot
        // bypass the check
        const image = await deps.images.resolveCallerImage(input.image);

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
    });

    const operation = await readOperation(deps.db, started.operationId);

    invariant(operation !== null, `operation ${started.operationId} went as soon as it was queued`);

    // a retry may come after the caller lost its access, so its imp is read after this check
    const live = started.isRetry ? await call.readCaller() : null;

    const made =
      operation.targetId === null ? undefined : await readImpById(deps.db, operation.targetId);

    if (live !== null) {
      const sight = {
        imp: made === undefined ? null : toImpAttributes(made),
        startedBy: parseOperationPrincipal(operation.principal),
      };

      // the imp may have moved to where the caller cannot see it
      if (!isOperationVisible({ principal: live.caller.principal, nowMs: live.nowMs }, sight)) {
        throw buildRetryConflictError(retryKey ?? '');
      }
    }

    return {
      operation: toCreateAnswer({
        operation,
        visible: toVisibleCreate(operation),
        parked: deps.operations.readParked(operation.id),
      }),
      imp: made ?? null,
    };
  };
}
