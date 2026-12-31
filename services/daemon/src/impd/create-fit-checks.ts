import { stat } from 'node:fs/promises';
import type { EgressPolicy } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import type { Config } from '../config';
import { buildImpClashError } from '../core/create/build-imp-clash-error';
import { requireFreeName } from '../core/create/require-free-name';
import { requireProjectImpName } from '../core/create/require-project-imp-name';
import { resolveCpuSettings } from '../core/create/resolve-cpu-settings';
import { resolveDiskBytes } from '../core/create/resolve-disk-bytes';
import type { CheckFit, FitAsk } from '../core/fits/types';
import { withRefusal } from '../core/fits/with-refusal';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import { requireGuestArch } from '../platform/arch/require-guest-arch';
import type { ImageRecord } from '../platform/db/image-record';
import { ImpClashError } from '../platform/db/imp-clash-error';
import type { ImpDatabase } from '../platform/db/open-database';
import { requireFreeHostLabel } from '../platform/db/require-free-host-label';
import type { ImpdDeps } from './impd-deps';

type FitConfig = Readonly<Pick<Config, 'https' | 'guestArch' | 'defaultDiskBytes'>>;

interface FitCheckParts {
  readonly host: { readonly hostCpus: number };
  readonly stored: {
    readonly images: {
      readonly resolveCallerImage: (name?: string) => Promise<ImageRecord>;
      readonly requireImageFiles: (image: ImageRecord) => Promise<void>;
    };
    readonly diskBudget: { readonly checkRoom: (bytes: number) => Promise<void> };
  };
  readonly egress: { readonly requirePolicy: (policy: EgressPolicy) => void };
  readonly services: {
    readonly networks: {
      readonly resolveNetworkIds: (names: readonly string[]) => Promise<unknown>;
    };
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
  const readImage = (ask: FitAsk) =>
    withRefusal(() => parts.stored.images.resolveCallerImage(ask.image ?? undefined));

  const readImageWithFiles = (ask: FitAsk) =>
    withRefusal(async () => {
      const image = await parts.stored.images.resolveCallerImage(ask.image ?? undefined);

      await parts.stored.images.requireImageFiles(image);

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
      makeCheckFit(async (ask) => {
        await parts.services.networks.resolveNetworkIds(ask.networks);
      }),
      makeCheckFit((ask) => {
        requireValidName(config.https, ask);
      }),
      makeImageCheck(readImage, (image) => {
        requireGuestArch(`image ${image.name}`, image.arch, config.guestArch);
      }),
      makeCheckFit((ask) => {
        if (ask.policy !== null) {
          parts.egress.requirePolicy(ask.policy);
        }
      }),
      makeImageCheck(readImageWithFiles, async (image, ask) => {
        await resolveDiskBytes(
          { defaultDiskBytes: config.defaultDiskBytes, readImageDiskBytes },
          { diskMib: ask.diskMib ?? undefined },
          image,
        );
      }),

      // a new disk is a clone, so it needs no room of its own at first
      makeCheckFit(() => parts.stored.diskBudget.checkRoom(0)),
      makeCheckFit((ask) => {
        resolveCpuSettings({ cpuLimit: ask.cpuLimit }, null, parts.host.hostCpus);
      }),
      makeCheckFit((ask) => requireUntakenName(deps.db, ask)),
    ],
  };
}

function makeCheckFit(require: (ask: FitAsk) => Promise<void> | void): CheckFit {
  return (ask, showError) =>
    withRefusal(async () => {
      await require(ask);

      return null;
    }, showError);
}

function requireValidName(https: FitConfig['https'], ask: Pick<FitAsk, 'name' | 'project'>): void {
  if (ask.name !== null) {
    requireProjectImpName(ask.name, ask.project);
    requireFreeName(https, ask.name, ask.project);
  }
}

// a rule about the image, which has nothing to refuse when the image isn't there
function makeImageCheck(
  readImage: (ask: FitAsk) => Promise<ImageRecord | Refused>,
  require: (image: ImageRecord, ask: FitAsk) => Promise<void> | void,
): CheckFit {
  return makeCheckFit(async (ask) => {
    const image = await readImage(ask);

    if (!isRefused(image)) {
      await require(image, ask);
    }
  });
}

async function requireUntakenName(
  db: ImpDatabase,
  ask: Pick<FitAsk, 'name' | 'project'>,
): Promise<void> {
  if (ask.name === null) {
    return;
  }

  const claim = { project: ask.project, name: ask.name, servicePorts: {} };

  const checked = await toSettledResult(requireFreeHostLabel(db, claim));

  if (checked.status === 'rejected') {
    throw checked.reason instanceof ImpClashError
      ? buildImpClashError(checked.reason, claim.project, claim.name)
      : checked.reason;
  }
}
