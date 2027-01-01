import type { GuestArch } from '@impz/api';
import type { Principal } from '../api/types';
import { formatOperationPrincipal } from '../core/events/format-operation-principal';
import type { HeldRecord } from '../core/turns/types';
import type { CheckedTarget } from '../core/write-imp/ask';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { buildTargetCaller } from '../services/access/build-target-caller';
import { requireAllowed } from '../services/access/principal/require-allowed';
import type { ImageRecord } from '../services/images/storage/image-record';
import { toApiImage } from '../services/images/to-api-image';
import type { Images } from '../services/images/types';
import type { createImpdCapture } from './create-impd-capture';
import type { ImpdStorage } from './create-impd-storage';
import { createTemplates } from './create-parts';
import type { TemplateDeps } from './create-parts';

type ImpCapture = ReturnType<ReturnType<ReturnType<typeof createImpdCapture>>['forImps']>;

interface TurnOptions {
  readonly signal: AbortSignal;
}

interface ImpdTemplateDeps {
  readonly config: { readonly guestArch: GuestArch };
  readonly db: ImpDatabase;
  readonly imps: {
    readonly withImp: <T>(
      source: CheckedTarget,
      work: (imp: HeldRecord) => Promise<T>,
      options: TurnOptions,
    ) => Promise<T>;
  };
  readonly captureDisk: ImpCapture['captureDisk'];
  readonly begin: TemplateDeps<ImageRecord>['begin'];
  readonly runOperation: TemplateDeps<ImageRecord>['runOperation'];
  readonly templateImages: ImpdStorage['templateImages'];
  readonly images: Pick<Images, 'requireNewName' | 'listImageAliases'>;
  readonly now: () => number;
}

export function createImpdTemplates(deps: Readonly<ImpdTemplateDeps>) {
  const images = deps.templateImages;

  const requireHostManager = async (principal: Principal, queries: ImpQueries): Promise<void> => {
    const live = await requireLiveCredential(queries, principal, deps.now());

    requireAllowed(live, 'manage', { on: 'host' });
  };

  return createTemplates<ImageRecord>({
    begin: deps.begin,
    runOperation: deps.runOperation,
    requirePublisher: (principal) => requireHostManager(principal, deps.db),
    requireNewName: (name) => deps.images.requireNewName(name, 'imp'),
    withSource: (call, signal, work) => {
      const principal = call.caller.principal;

      const target = {
        kind: 'resolved' as const,
        imp: call.imp,
        caller: buildTargetCaller(principal),
        by: call.by,
      };

      return deps.imps.withImp(
        target,
        (imp) =>
          work({
            imp,
            capture: async (files) => {
              await deps.captureDisk(imp, {
                id: files,
                kind: 'template',
                isHidden: true,
                holds: [{ holder: images.newHold.holder, label: null }],
                principal: formatOperationPrincipal(principal.id),
              });
            },
          }),
        { signal },
      );
    },
    publishImage: (files, template) => {
      const { publisher, ...image } = template;

      return images.publishImage(files, {
        ...image,
        check: (queries) => requireHostManager(publisher, queries),
      });
    },
    dropFiles: images.dropFiles,
    showImage: async (image) => {
      const aliases = await deps.images.listImageAliases([image.name]);

      return toApiImage(image, aliases.get(image.name) ?? []);
    },
    formatStarter: formatOperationPrincipal,
    arch: deps.config.guestArch,
    newID: () => Bun.randomUUIDv7(),
    now: deps.now,
    logMade: (made) => {
      getImpdLogger('image').with({ imp: made.imp }).info('template {name} in {durationMs}ms', {
        name: made.name,
        durationMs: made.durationMs,
      });
    },
  });
}
