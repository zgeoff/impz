import type { MessageInitShape } from '@bufbuild/protobuf';
import type { ErrorSchema, PreviousSchema, ResumeFrom, ResumeSchema } from '@impz/agent-protocol';
import type { OutputRing } from './create-output-ring';

type AgentErrorInit = MessageInitShape<typeof ErrorSchema>;

// a run of a session, whose output the ring holds the end of
interface SessionRun {
  readonly bootId: string;
  readonly generation: string;
  readonly isLogged: boolean;
  readonly ring: OutputRing;
}

export interface OutputPlace {
  readonly bootId: string;
  readonly executionGeneration: string;
  readonly bufferStart: number;
  readonly end: number;
  readonly offset: number;
  readonly prelude: number;
  readonly log?: boolean;
  readonly previous?: MessageInitShape<typeof PreviousSchema>;
  readonly resume?: MessageInitShape<typeof ResumeSchema>;
}

// Where a viewer or a tap starts to read a session's output, as session.go's placeLocked puts it.
export function placeResume(
  run: SessionRun,
  resume: ResumeFrom | undefined,
): OutputPlace | (AgentErrorInit & { readonly code: string }) {
  const start = run.ring.start();
  const end = run.ring.end();

  const now = {
    bootId: run.bootId,
    executionGeneration: run.generation,
    bufferStart: start,
    end,
    offset: start,
    prelude: 0,
    ...(run.isLogged && { log: true }),
  };

  if (resume === undefined) {
    return now;
  }

  if (!Number.isInteger(resume.offset) || resume.offset < 0) {
    return {
      code: 'BAD_REQUEST',
      message: `resume offset ${String(resume.offset)} is not a whole number of bytes`,
    };
  }

  if (resume.executionGeneration !== run.generation) {
    return {
      ...now,
      resume: {
        kind: 'generation_changed',
        executionGeneration: run.generation,
        firstOffset: start,
      },
    };
  }

  if (resume.offset > end) {
    return {
      code: 'INVALID_RESUME',
      message: `offset ${String(resume.offset)} is past the end of the output, ${String(end)}`,
      data: { end, bufferStart: start },
    };
  }

  return resume.offset >= start
    ? { ...now, offset: resume.offset, resume: { kind: 'exact' } }
    : { ...now, resume: { kind: 'gap', from: resume.offset, to: start } };
}
