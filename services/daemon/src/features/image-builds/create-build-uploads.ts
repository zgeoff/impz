import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BuildContextQuery } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { createActor } from 'xstate';
import type { Actor } from 'xstate';
import type { Caller } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { BuildSlots } from './build-slots';
import { buildUploadMachine } from './build-upload-machine';
import type { BuildRun, BuildRuns } from './create-build-runs';
import type { BuildCaller, ImageBuildDeps } from './types';
import { readUploadLimit, writeUploadBody } from './write-upload-body';

// A client follows its upload with the build at once, so a context still here after this long
// has lost its client.
const UPLOAD_TTL_MS = 5 * 60_000;

interface BuildUpload {
  readonly tarPath: string;
  readonly query: BuildContextQuery;
  readonly run: BuildRun;
  readonly release: () => void;
}

interface UploadTicket {
  readonly id: string;
  readonly expiresAt: Date;
}

interface HeldUpload {
  readonly upload: BuildUpload;
  readonly owner: string;
  readonly actor: Actor<typeof buildUploadMachine>;
}

export interface BuildUploads {
  readonly addUpload: (
    request: Request,
    query: BuildContextQuery,
    caller: Caller,
  ) => Promise<UploadTicket | Refused>;

  // an upload goes to the credential that sent it, once
  readonly takeUpload: (id: string, caller: BuildCaller) => BuildUpload | Refused;

  // lets go of each upload that waits, and takes no more
  readonly close: () => void;
}

interface BuildUploadsDeps extends Pick<
  ImageBuildDeps,
  'withRoom' | 'settings' | 'nowMs' | 'startTimer' | 'log'
> {
  readonly slots: BuildSlots;
  readonly runs: BuildRuns;
}

interface UploadEnds {
  // cuts the upload while its body still comes
  readonly signal: AbortSignal;

  // the upload was let go, and its room with it
  readonly freed: Promise<void>;
}

export function createBuildUploads(deps: Readonly<BuildUploadsDeps>): BuildUploads {
  const settings = deps.settings;
  const maxBytes = settings.maxContextBytes;

  const held = new Map<string, HeldUpload>();
  const closing = new AbortController();

  const clock = {
    setTimeout: (fire: () => void, durationMs: number) => deps.startTimer(fire, durationMs),
    clearTimeout: (stop: unknown) => {
      if (isStopTimer(stop)) {
        stop();
      }
    },
  };

  const removeTar = (tarPath: string): void => {
    try {
      rmSync(tarPath, { force: true });
    } catch (error) {
      deps.log.warn('build context {path} not removed: {error}', {
        path: tarPath,
        error: getErrorMessage(error),
      });
    }
  };

  // Writes the body to the file. The room for it stays held until the upload is let go.
  const writeInRoom = (
    body: ReadableStream<Uint8Array> | null,
    tarPath: string,
    limitBytes: number,
    ends: Readonly<UploadEnds>,
  ): Promise<Refused | null> => {
    const written = Promise.withResolvers<Refused | null>();

    const holding = deps.withRoom(limitBytes, async () => {
      const refused = await writeUploadBody(body, tarPath, {
        limitBytes,
        maxBytes,
        signal: ends.signal,
      });

      written.resolve(refused);

      if (refused === null) {
        await ends.freed;
      }

      return null;
    });

    return Promise.race([written.promise, holding]);
  };

  return {
    addUpload: async (request, query, caller) => {
      const limitBytes = readUploadLimit(request, maxBytes);

      if (isRefused(limitBytes)) {
        return limitBytes;
      }

      const releaseSlot = deps.slots.claim();

      if (isRefused(releaseSlot)) {
        return releaseSlot;
      }

      const run = deps.runs.start(query.name, 'upload');
      const id = Bun.randomUUIDv7();
      const tarPath = join(settings.uploadFolder, `${id}.tar`);
      const freed = Promise.withResolvers<void>();

      const free = (): void => {
        held.delete(id);
        freed.resolve();

        removeTar(tarPath);

        run.end();

        releaseSlot();
      };

      const findEnd = (): Refused | null => {
        if (closing.signal.aborted) {
          return buildStoppingRefusal();
        }

        return caller.ended.aborted ? buildEndedRefusal() : null;
      };

      try {
        const refused = await writeInRoom(request.body, tarPath, limitBytes, {
          signal: AbortSignal.any([request.signal, closing.signal, caller.ended]),
          freed: freed.promise,
        });

        const ended = findEnd() ?? refused;

        if (ended !== null) {
          free();

          return ended;
        }
      } catch (error) {
        free();

        const ended = findEnd();

        if (ended !== null) {
          return ended;
        }

        throw error;
      }

      const expiresAtMs = deps.nowMs() + UPLOAD_TTL_MS;

      const actor = createActor(buildUploadMachine, {
        input: { ttlMs: UPLOAD_TTL_MS, free },
        clock,
      });

      const upload = {
        tarPath,
        query,
        run,
        release: () => {
          actor.send({ type: 'release' });
        },
      };

      held.set(id, { upload, owner: formatOwner(caller.principal), actor });
      run.setExpiry(expiresAtMs);
      actor.start();

      return { id, expiresAt: new Date(expiresAtMs) };
    },
    takeUpload: (id, caller) => {
      const entry = held.get(id);

      if (entry?.owner !== formatOwner(caller)) {
        return buildRefused(
          'NOT_FOUND',
          `build context upload ${id} not found; upload the context again`,
          { kind: 'image', name: id },
        );
      }

      held.delete(id);
      entry.actor.send({ type: 'take' });
      entry.upload.run.setExpiry(null);

      return entry.upload;
    },
    close: () => {
      closing.abort();

      for (const entry of held.values()) {
        entry.actor.send({ type: 'stop' });
      }
    },
  };
}

function isStopTimer(value: unknown): value is () => void {
  return typeof value === 'function';
}

function buildStoppingRefusal(): Refused {
  return buildRefused('SERVICE_UNAVAILABLE', 'impd is stopping; upload the context again');
}

function buildEndedRefusal(): Refused {
  return buildRefused(
    'UNAUTHORIZED',
    'the credential behind this upload ended or lost a permission; upload the context again, and sign in first if you logged out',
  );
}

function formatOwner(caller: BuildCaller): string {
  return JSON.stringify([caller.kind, caller.display, caller.credentialId]);
}
