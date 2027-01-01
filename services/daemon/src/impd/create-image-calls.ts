import type { ApiAudit } from '../services/access/audit/api-audit';
import { buildTargetCaller } from '../services/access/build-target-caller';
import { createImageOpStreamer } from './create-image-op-streamer';
import type { ImpdTemplates } from './create-impd-templates';
import type { ImageCalls } from './create-parts';

interface ImageCallHost {
  readonly images: ImageCalls['images'];
  readonly templates: ImpdTemplates;
  readonly audit: Pick<ApiAudit, 'record'>;
}

export function createImageCalls(
  boundaries: Readonly<Parameters<typeof createImageOpStreamer>[0]>,
  host: Readonly<ImageCallHost>,
): ImageCalls {
  return {
    images: host.images,
    createTemplate: (request) =>
      host.templates.createTemplate(
        { kind: 'resolved', imp: request.source, caller: buildTargetCaller(request.caller) },
        request.name,
        request.guard,
      ),
    streamAdd: createImageOpStreamer(boundaries),
    recordAdd: (add, failure) => {
      host.audit.record(
        {
          procedure: 'images.addStream',
          actor: add.caller,
          imp: add.source,
          startedAt: add.startedAtMs,
          detail: add.reference,
        },
        failure,
      );
    },
    nowMs: boundaries.clock.now,
  };
}
