import * as z from 'zod';
import type { AnswerLimit } from '../public/procedure-rules';
import type { PublicPart, PublicProcedure, PublicProcedures } from '../public/public-part';
import { collectProcedureAccess } from './collect-procedure-access';

interface ProcedureLimit {
  readonly deadlineMs: number | null;
  readonly liftsIdle: boolean;
}

// Drop each entry when its owner declares the procedure.
const LEGACY_HOURS = new Map([
  ['backups.run', 24],
  ['backups.restore', 24],
  ['backups.check', 24],
  ['images.add', 6],
  ['images.build', 6],
  ['system.gc', 1],
  ['moves.send', 6],
  ['moves.abort', 1],
]);

// These older declarations predate the optional imp filter on "any" access.
const LEGACY_FILTERS = new Set(['audit.list', 'audit.refused', 'audit.calls']);

// Waits a fixed 60 s, so its input holds no wait to read.
const FIXED_WAITS = new Set(['operations.wait']);

export function collectProcedureLimits(
  legacy: object,
  parts: Readonly<Record<string, PublicPart>>,
): ReadonlyMap<string, ProcedureLimit> {
  const limits = new Map<string, ProcedureLimit>();

  for (const entry of collectProcedureAccess(legacy)) {
    const path = entry.path;
    const access = entry.access;
    const hours = LEGACY_HOURS.get(path);

    limits.set(path, {
      deadlineMs: hours === undefined ? null : deadline({ hours }),
      liftsIdle:
        hours !== undefined ||
        LEGACY_FILTERS.has(path) ||
        access?.on === 'imp' ||
        access?.on === 'grant' ||
        (access?.on === 'any' && access.filter !== undefined),
    });
  }

  const visit = (procedures: PublicProcedures, prefix: string): void => {
    for (const [name, node] of Object.entries(procedures)) {
      const path = prefix + name;

      if (isProcedure(node)) {
        const access = node.rules.access;
        const answerLimit = node.rules.answersWithin;
        const deadlineMs = answerLimit === null ? null : deadline(answerLimit);

        limits.set(path, {
          deadlineMs,
          liftsIdle:
            (deadlineMs !== null && deadlineMs > 25_000) ||
            access.on === 'imp' ||
            access.on === 'grant' ||
            (access.on === 'any' && access.filter !== undefined) ||
            FIXED_WAITS.has(path) ||
            hasWait(node.input, new Set()),
        });
      } else {
        visit(node, `${path}.`);
      }
    }
  };

  for (const part of Object.values(parts)) {
    visit(part.procedures ?? {}, '');
  }

  return limits;
}

function deadline(limit: AnswerLimit): number {
  const durationMs = 'seconds' in limit ? limit.seconds * 1000 : limit.hours * 3_600_000;

  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new Error('Procedure deadline out of range');
  }

  return durationMs;
}

function isProcedure(node: PublicProcedure | PublicProcedures): node is PublicProcedure {
  return 'rules' in node && 'input' in node && node.input instanceof z.ZodType && 'output' in node;
}

function hasWait(schema: unknown, seen: Set<unknown>): boolean {
  if (seen.has(schema)) {
    return false;
  }

  seen.add(schema);

  if (schema instanceof z.ZodObject) {
    return Object.hasOwn(schema.shape, 'waitSeconds');
  }

  if (schema instanceof z.ZodUnion || schema instanceof z.ZodXor) {
    return schema.options.some((choice: unknown) => hasWait(choice, seen));
  }

  if (schema instanceof z.ZodIntersection) {
    return hasWait(schema.def.left, seen) || hasWait(schema.def.right, seen);
  }

  if (schema instanceof z.ZodPipe) {
    return hasWait(schema.in, seen) || hasWait(schema.out, seen);
  }

  if (schema instanceof z.ZodType) {
    const def: {
      readonly type: string;
      readonly innerType?: z.ZodType;
      readonly getter?: () => z.ZodType;
    } = schema.def;

    return hasWait(def.innerType ?? def.getter?.(), seen);
  }

  return false;
}
