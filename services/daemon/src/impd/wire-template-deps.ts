import { formatImpRef } from '@impz/api';
import type { GuestArch } from '@impz/api';
import { formatOperationPrincipal } from '../core/events/format-operation-principal';
import type { Refused } from '../core/tables/refused';
import type { HeldImp } from '../core/turns/types';
import type { Captures } from '../core/types';
import type { CallAsk } from '../core/write-imp/ask';
import type { ImpDatabase } from '../platform/db/open-database';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { toApiImage } from '../services/images/to-api-image';
import type { Images } from '../services/images/types';
import { checkHostManager } from './check-host-manager';
import type { TemplateDeps } from './create-parts';
import type { ImageRecord } from './images/image-record';
import type { ImpdImages } from './types';

interface TurnOptions {
  readonly signal: AbortSignal;
}

interface TemplateSources {
  readonly config: { readonly guestArch: GuestArch };
  readonly db: ImpDatabase;
  readonly imps: {
    readonly withImp: <T>(
      ask: CallAsk,
      work: (imp: HeldImp) => Promise<T>,
      options: TurnOptions,
    ) => Promise<T | Refused>;
  };
  readonly captureDisk: Captures['captureDisk'];
  readonly begin: TemplateDeps<ImageRecord>['begin'];
  readonly runOperation: TemplateDeps<ImageRecord>['runOperation'];
  readonly templateImages: ImpdImages['templateImages'];
  readonly images: Pick<Images, 'checkNewName' | 'listImageAliases'>;
  readonly now: () => number;
}

export function wireTemplateDeps(sources: Readonly<TemplateSources>): TemplateDeps<ImageRecord> {
  const images = sources.templateImages;

  return {
    begin: sources.begin,
    runOperation: sources.runOperation,
    checkPublisher: (principal) => checkHostManager(sources.db, principal, sources.now()),
    checkNewName: (name) => sources.images.checkNewName(name, 'imp'),
    withSource: (call, signal, work) => {
      const principal = call.caller.principal;

      return sources.imps.withImp(
        {
          id: call.imp.id,
          by: call.by,
          reference: formatImpRef(call.imp),
          callerID: principal.id,
        },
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
        check: (queries) => checkHostManager(queries, publisher, sources.now()),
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
