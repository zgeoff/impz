import { stat } from 'node:fs/promises';
import type { EgressPolicy } from '@impz/api';
import type { Config } from '../config';
import { checkFreeName } from '../core/create/check-free-name';
import { checkGuestArch } from '../core/create/check-guest-arch';
import { checkProjectImpName } from '../core/create/check-project-imp-name';
import { resolveCpuSettings } from '../core/create/resolve-cpu-settings';
import { resolveDiskBytes } from '../core/create/resolve-disk-bytes';
import type { CheckFit, FitAsk } from '../core/fits/types';
import { withRefusal } from '../core/fits/with-refusal';
import { checkFreeHostLabel } from '../core/rows/check-free-host-label';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImageRecord } from './images/image-record';
import type { ImpdDeps } from './impd-deps';

type FitConfig = Readonly<Pick<Config, 'https' | 'guestArch' | 'defaultDiskBytes'>>;

interface FitCheckParts {
  readonly host: { readonly hostCpus: number };
  readonly stored: {
    readonly images: {
      readonly resolveCallerImage: (name?: string) => Promise<ImageRecord | Refused>;
      readonly requireImageFiles: (image: ImageRecord) => Promise<void>;
    };
    readonly diskBudget: { readonly checkRoom: (bytes: number) => Promise<void> };
  };
  readonly egress: { readonly checkPolicy: (policy: EgressPolicy) => Refused | null };
  readonly networks: {
    readonly checkNetworks: (names: readonly string[]) => Promise<Refused | null>;
  };
}

export interface FitChecks {
  readonly images: CheckFit;
  readonly others: readonly CheckFit[];
}

// The rules that a create runs before it asks for memory, in the order that it runs them. The images
// part takes its own; the rest wait here for the parts that will own them.
export function createFitChecks(
  config: FitConfig,
  deps: Pick<ImpdDeps, 'db' | 'storage'>,
  parts: FitCheckParts,
): FitChecks {
  const readImage = (ask: FitAsk) => parts.stored.images.resolveCallerImage(ask.image ?? undefined);

  const readImageWithFiles = (ask: FitAsk) =>
    withRefusal(async () => {
      const image = await readImage(ask);

      if (!isRefused(image)) {
        await parts.stored.images.requireImageFiles(image);
      }

      return image;
    });

  const readImageDiskBytes = async (storageKey: string) => {
    const path = await deps.storage.openPart(storageKey, 'disk');
    const disk = await stat(path);

    return disk.size;
  };

  return {
    images: async (ask) => {
      const image = await readImageWithFiles(ask);

      return isRefused(image) ? image : null;
    },
    others: [
      (ask) => parts.networks.checkNetworks(ask.networks),
      (ask) => Promise.resolve(checkValidName(config.https, ask)),
      async (ask) => {
        const image = await readImage(ask);

        // the images part gives the reason for an image that isn't there
        return isRefused(image)
          ? null
          : checkGuestArch(`image ${image.name}`, image.arch, config.guestArch);
      },
      (ask) => {
        const refused = ask.policy === null ? null : parts.egress.checkPolicy(ask.policy);

        return Promise.resolve(refused);
      },
      (ask) =>
        withRefusal(async () => {
          const image = await readImageWithFiles(ask);

          if (isRefused(image)) {
            return null;
          }

          const diskBytes = await resolveDiskBytes(
            { defaultDiskBytes: config.defaultDiskBytes, readImageDiskBytes },
            { diskMib: ask.diskMib ?? undefined },
            image,
          );

          return isRefused(diskBytes) ? diskBytes : null;
        }),

      // a new disk is a clone, so it needs no room of its own at first
      () =>
        withRefusal(async () => {
          await parts.stored.diskBudget.checkRoom(0);

          return null;
        }),
      (ask) => {
        const cpu = resolveCpuSettings({ cpuLimit: ask.cpuLimit }, null, parts.host.hostCpus);
        const refused = isRefused(cpu) ? cpu : null;

        return Promise.resolve(refused);
      },
      (ask) =>
        ask.name === null
          ? Promise.resolve(null)
          : checkFreeHostLabel(deps.db, {
              project: ask.project,
              name: ask.name,
              servicePorts: {},
            }),
    ],
  };
}

function checkValidName(
  https: FitConfig['https'],
  ask: Pick<FitAsk, 'name' | 'project'>,
): Refused | null {
  return ask.name === null
    ? null
    : (checkProjectImpName(ask.name, ask.project) ?? checkFreeName(https, ask.name, ask.project));
}
