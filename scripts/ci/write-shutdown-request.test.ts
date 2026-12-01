import { expect, test } from 'bun:test';
import { FRAME_TYPES, buildFrameDecoder, decodeJsonPayload } from '@impz/agent-protocol';

test('it writes one request frame that asks the agent to shut down', () => {
  const script = new URL('write-shutdown-request.ts', import.meta.url).pathname;

  const result = Bun.spawnSync(['bun', script]);
  const frames = buildFrameDecoder().push(result.stdout);

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });

  expect(frames.map((frame) => [frame.type, decodeJsonPayload(frame)])).toStrictEqual([
    [FRAME_TYPES.request, { op: 'shutdown' }],
  ]);
});
