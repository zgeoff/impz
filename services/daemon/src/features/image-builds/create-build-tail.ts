import { IMAGE_BUILD_LOG_MAX_CHARS } from '@impz/api';

const MAX_LINES = 20;
const VERTEX_LINE = /^#(?<id>\d+) (?<rest>.*)$/v;
const EXIT_CODE = /exit code: (?<code>\d+)/v;

export interface BuildFailure {
  readonly step: string | null;
  readonly exitCode: number | null;
  readonly lines: string[];
}

export interface BuildTail {
  readonly readLine: (line: string) => void;
  readonly readFailure: () => BuildFailure;

  // for a build that was cut before Docker could say what failed: names the step that wrote last
  readonly readCut: () => BuildFailure;
}

// Follows the lines of `docker build --progress=plain`, and keeps what a caller needs to correct the
// Dockerfile. `#3 [2/5] RUN make` names vertex 3, and `#3 ERROR: … exit code: 2` ends it.
export function createBuildTail(): BuildTail {
  const names = new Map<string, string>();

  const lines: string[] = [];
  const failure: { step: string | null; exitCode: number | null } = { step: null, exitCode: null };
  const latest: { step: string | null } = { step: null };

  return {
    readLine: (line) => {
      lines.push(line.slice(0, IMAGE_BUILD_LOG_MAX_CHARS));
      lines.splice(0, lines.length - MAX_LINES);

      const vertex = VERTEX_LINE.exec(line)?.groups;
      const id = vertex?.['id'];
      const rest = vertex?.['rest'] ?? line;

      if (rest.startsWith('ERROR')) {
        const code = EXIT_CODE.exec(rest)?.groups?.['code'];

        failure.step ??= names.get(id ?? '') ?? null;
        failure.exitCode ??= code === undefined ? null : Number(code);
      } else if (id !== undefined && !names.has(id)) {
        names.set(id, rest);
      }

      if (id !== undefined) {
        latest.step = names.get(id) ?? null;
      }
    },
    readFailure: () => ({ ...failure, lines: [...lines] }),
    readCut: () => ({
      step: failure.step ?? latest.step,
      exitCode: failure.exitCode,
      lines: [...lines],
    }),
  };
}
