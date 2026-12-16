import {
  ErrorResponseSchema,
  FRAME_TYPES,
  PingSchema,
  ReidentifiedSchema,
  RequestSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';

interface StubReidentifyAgentOptions {
  // an agent from before 0.22.0 answers every `reidentify` with UNKNOWN_OP
  readonly knowsReidentify: boolean;

  readonly stack?: Readonly<AsyncDisposableStack>;
}

// An agent that takes a new identity as the real one does: the first request of a claim ID draws a
// new boot ID, a repeat of that claim ID gets the first answer, and every ping reports the boot ID
// that the agent has from then on.
export async function startStubReidentifyAgent(
  vsockPath: string,
  options: Readonly<StubReidentifyAgentOptions>,
) {
  const claims: string[] = [];

  const answers = new Map<string, string>();

  const boot = { id: 'boot-0', count: 0 };
  const closeWith = options.stack === undefined ? {} : { stack: options.stack };

  const agent = await startStubAgent(
    vsockPath,
    (socket, request, frames) => {
      if (frames.length !== 1) {
        return;
      }

      const decoded = decodeMessageFrame(RequestSchema, request);

      if (decoded.op === 'ping') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
            ok: true,
            version: options.knowsReidentify ? '0.22.0' : '0.21.0',
            bootId: boot.id,
          }),
        );

        return;
      }

      if (decoded.op !== 'reidentify' || !options.knowsReidentify) {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
            error: { code: 'UNKNOWN_OP', message: `unknown op ${decoded.op}` },
          }),
        );

        return;
      }

      const claimId = decoded.reidentify?.claimId ?? '';

      if (!answers.has(claimId)) {
        boot.count += 1;
        boot.id = `boot-${String(boot.count)}`;

        claims.push(claimId);
        answers.set(claimId, boot.id);
      }

      socket.end(
        encodeMessageFrame(FRAME_TYPES.response, ReidentifiedSchema, {
          bootId: answers.get(claimId) ?? '',
        }),
      );
    },
    closeWith,
  );

  return {
    // the claim IDs whose identity the agent took, in order; a repeat adds none
    claims,
    received: agent.received,
    close: agent.close,
  };
}
