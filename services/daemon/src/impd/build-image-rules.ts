import { checkReferenceRegistry } from '../services/images/pull/check-reference-registry';
import { formatFailureTail } from '../services/images/pull/format-failure-tail';
import { parseImageReference } from '../services/images/pull/parse-image-reference';
import { pickRepoDigest, requireImagePlatform } from '../services/images/pull/pick-repo-digest';
import { readEnginePlatform } from '../services/images/pull/read-engine-platform';
import { readImageInspect } from '../services/images/pull/read-image-inspect';
import { runGuestPull } from '../services/images/pull/run-guest-pull';
import { toEngineRun } from '../services/images/pull/to-engine-run';
import { buildImpdLog } from './build-impd-log';
import type { ImageBuildDeps } from './create-parts';
import { toBuildRefusal } from './to-build-refusal';
import { toImageFailure } from './to-image-failure';

// A build judges an outside image as a pull does.
export function buildImageRules(): ImageBuildDeps['rules'] {
  const log = buildImpdLog('image');

  return {
    readPlatform: (exec, signal) => readEnginePlatform(toEngineRun(exec), signal),
    readInspect: (exec, ref, signal) => readImageInspect(toEngineRun(exec), ref, signal),
    checkRegistry: checkReferenceRegistry,
    formatKey: (ref) => {
      const named = parseImageReference(ref);

      return `${named.registry}/${named.path}:${named.tag ?? 'latest'}@${named.digest ?? ''}`;
    },
    checkPlatform: (subject, inspect, platform) => {
      try {
        requireImagePlatform(subject, inspect, platform);

        return null;
      } catch (error) {
        return toBuildRefusal(toImageFailure(error));
      }
    },
    pickRepoDigest,
    formatFailure: formatFailureTail,
    runPull: (exec, argv, signal) => runGuestPull(toEngineRun(exec), argv, signal, log),
  };
}
