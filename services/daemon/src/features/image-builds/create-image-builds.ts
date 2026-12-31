import type { Image } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { ApiPart, Handlers } from '../../api/types';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { createBuildSlots } from './build-slots';
import { buildUploadRoute } from './build-upload-route';
import { createBuildRuns } from './create-build-runs';
import type { BuildRun } from './create-build-runs';
import { createBuildUploads } from './create-build-uploads';
import { runFolderBuild } from './run-folder-build';
import { runTarBuild } from './run-tar-build';
import type { BuildCaller, BuildReport, HelperReport, ImageBuildDeps } from './types';

interface ImageBuilds extends ApiPart {
  readonly name: 'image-builds';
  readonly procedures: Handlers<'image-builds'>;
  readonly open: () => Promise<() => Promise<void>>;
}

type BuildProcedures = ImageBuilds['procedures']['images'];

interface HostBuild {
  readonly contextDir: string;
  readonly name: string;
  readonly dockerfile?: string | undefined;
}

interface UploadedBuild {
  readonly upload: string;

  // the image's name, which the upload gave
  readonly onTaken: (imageName: string) => void;
}

const NO_REPORT: BuildReport = {
  setPhase: () => {},
  output: { emitLog: () => {}, setStep: () => {} },
};

export function createImageBuilds(deps: ImageBuildDeps): ImageBuilds {
  const slots = createBuildSlots();
  const runs = createBuildRuns(deps.nowMs);
  const uploads = createBuildUploads({ ...deps, slots, runs });

  // An unexpected failure comes from the helper or the host, such as a helper out of disk. Its
  // reason goes to every caller but one who left.
  const runShown = async (
    name: string,
    signal: AbortSignal,
    build: () => Promise<Image | Refused>,
  ): Promise<Image | Refused> => {
    try {
      const answer = await build();

      // an image that got its name stays, even when the caller has left since
      if (isRefused(answer)) {
        signal.throwIfAborted();
      }

      return answer;
    } catch (error) {
      signal.throwIfAborted();

      const message = getErrorMessage(error);

      deps.log.error('image build {name} failed: {error}', { name, error: message });

      return buildRefused('BUILD_FAILED', message, { step: null, exitCode: null, lines: [] });
    }
  };

  const runHostBuild = async (
    input: Readonly<HostBuild>,
    by: BuildCaller,
    signal: AbortSignal,
    report: Readonly<BuildReport>,
  ): Promise<Image | Refused> => {
    const release = slots.claim();

    if (isRefused(release)) {
      return release;
    }

    const run = runs.start(input.name, 'host');

    try {
      return await runShown(input.name, signal, () =>
        runFolderBuild(
          deps,
          { ...input, dockerfile: input.dockerfile, by },
          buildHelperReport(run, report, signal),
        ),
      );
    } finally {
      run.end();

      release();
    }
  };

  const runUploadedBuild = async (
    input: Readonly<UploadedBuild>,
    by: BuildCaller,
    signal: AbortSignal,
    report: Readonly<BuildReport>,
  ): Promise<Image | Refused> => {
    const upload = uploads.takeUpload(input.upload, by);

    if (isRefused(upload)) {
      return upload;
    }

    const query = upload.query;

    input.onTaken(query.name);
    upload.run.setPhase('build');

    try {
      return await runShown(query.name, signal, () =>
        runTarBuild(
          deps,
          { tarPath: upload.tarPath, name: query.name, dockerfile: query.dockerfile, by },
          buildHelperReport(upload.run, report, signal),
        ),
      );
    } finally {
      upload.release();
    }
  };

  const runBuild: BuildProcedures['build'] = (input, call) =>
    runHostBuild(input, call.caller.principal, call.signal, NO_REPORT);

  const streamBuild: BuildProcedures['buildStream'] = (input, call) => {
    const caller = call.caller.principal;
    const audited: { imageName: string | null } = { imageName: null };
    const startedAtMs = deps.nowMs();

    const options = {
      signal: call.signal,
      logs: input.logs === true,
      record: (failure: unknown) => {
        deps.recordBuild({ caller, startedAtMs, ...audited }, failure);
      },
    };

    if ('contextDir' in input) {
      const events = deps.streamBuild(
        (signal, report) => runHostBuild(input, caller, signal, report),
        { ...options, firstPhase: 'pack' },
      );

      return Promise.resolve(events);
    }

    const uploaded = {
      upload: input.upload,
      onTaken: (imageName: string) => {
        audited.imageName = imageName;
      },
    };

    const events = deps.streamBuild(
      (signal, report) => runUploadedBuild(uploaded, caller, signal, report),
      { ...options, firstPhase: 'build' },
    );

    return Promise.resolve(events);
  };

  const closeUploads = (): Promise<void> => {
    uploads.close();

    return Promise.resolve();
  };

  return {
    name: 'image-builds',
    procedures: {
      images: {
        build: runBuild,
        buildStream: streamBuild,
        builds: () => Promise.resolve(runs.list()),
      },
    },
    routes: [buildUploadRoute(deps, uploads)],
    open: () => Promise.resolve(closeUploads),
  };
}

// The list of builds shows what the caller's own stream does.
function buildHelperReport(
  run: BuildRun,
  report: Readonly<BuildReport>,
  signal: AbortSignal,
): HelperReport {
  return {
    signal,
    setBuilder: run.setBuilder,
    setPhase: (phase) => {
      run.setPhase(phase);
      report.setPhase(phase);
    },
    output: {
      emitLog: report.output.emitLog,
      setStep: (step) => {
        run.setStep(step);
        report.output.setStep(step);
      },
    },
  };
}
