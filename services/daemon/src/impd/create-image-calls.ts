import { toRefusalError } from '../api/to-refusal-error';
import { isRefused } from '../core/tables/refused';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { createImageOpStreamer } from './create-image-op-streamer';
import type { ImageCalls } from './create-image-parts';

interface ImageCallHost {
  readonly images: ImageCalls['images'];
  readonly audit: Pick<ApiAudit, 'record'>;
}

export function createImageCalls(
  boundaries: Readonly<Parameters<typeof createImageOpStreamer>[0]>,
  host: Readonly<ImageCallHost>,
): ImageCalls {
  return {
    images: host.images,
    streamAdd: createImageOpStreamer(boundaries),
    recordAdd: (add, failure) => {
      const error = isRefused(failure) ? toRefusalError(failure) : failure;

      host.audit.record(
        {
          procedure: 'images.addStream',
          actor: add.caller,
          imp: null,
          startedAt: add.startedAtMs,
          detail: add.reference,
        },
        error,
      );
    },
    nowMs: boundaries.clock.now,
  };
}
