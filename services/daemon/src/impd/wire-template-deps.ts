import type { GuestArch } from '@impz/api';
import type { Principal } from '../api/types';
import type { Captures } from '../core/create-captures';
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
import type { ImpdImages } from './create-impd-images';
import type { TemplateDeps } from './create-parts';

interface TurnOptions {
  readonly signal: AbortSignal;
}

interface TemplateSources {
  readonly config: { readonly guestArch: GuestArch };
  readonly db: ImpDatabase;
  readonly imps: {
    readonly withImp: <T>(
      source: CheckedTarget,
      work: (imp: HeldRecord) => Promise<T>,
      options: TurnOptions,
    ) => Promise<T>;
  };
  readonly captureDisk: Captures['captureDisk'];
  readonly begin: TemplateDeps<ImageRecord>['begin'];
  readonly runOperation: TemplateDeps<ImageRecord>['runOperation'];
  readonly templateImages: ImpdImages['templateImages'];
  readonly images: Pick<Images, 'requireNewName' | 'listImageAliases'>;
  readonly now: () => number;
}

export function wireTemplateDeps(sources: Readonly<TemplateSources>): TemplateDeps<ImageRecord> {
  const images = sources.templateImages;

  const requireHostManager = async (principal: Principal, queries: ImpQueries): Promise<void> => {
    const live = await requireLiveCredential(queries, principal, sources.now());

    requireAllowed(live, 'manage', { on: 'host' });
  };

  return {
    begin: sources.begin,
    runOperation: sources.runOperation,
    requirePublisher: (principal) => requireHostManager(principal, sources.db),
    requireNewName: (name) => sources.images.requireNewName(name, 'imp'),
    withSource: (call, signal, work) => {
      const principal = call.caller.principal;

      const target = {
        kind: 'resolved' as const,
        imp: call.imp,
        caller: buildTargetCaller(principal),
        by: call.by,
      };

      return sources.imps.withImp(
        target,
        (imp) =>
          work({
            imp,
            capture: async (files) => {
              await sources.captureDisk(imp, {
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
      const aliases = await sources.images.listImageAliases([image.name]);

      return toApiImage(image, aliases.get(image.name) ?? []);
    },
    formatStarter: formatOperationPrincipal,
    arch: sources.config.guestArch,
    newID: () => Bun.randomUUIDv7(),
    now: sources.now,
    logMade: (made) => {
      getImpdLogger('image').with({ imp: made.imp }).info('template {name} in {durationMs}ms', {
        name: made.name,
        durationMs: made.durationMs,
      });
    },
  };
}
