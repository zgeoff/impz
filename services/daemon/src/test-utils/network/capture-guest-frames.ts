import * as z from 'zod';

const STUB_GUEST = new URL('stub-guest.py', import.meta.url).pathname;

const FrameSchema = z.object({
  source: z.string(),
  destination: z.string(),
  protocol: z.string(),
  port: z.number(),
});

type Frame = z.infer<typeof FrameSchema>;

// what the host end of the veth sees while the stand-in guest does something: the capture says
// when it listens, and stops when told
export async function captureGuestFrames(
  hostIf: string,
  act: () => Promise<string>,
): Promise<{ seen: Frame[]; acted: string }> {
  const child = Bun.spawn(['python3', '-I', STUB_GUEST, 'capture', hostIf], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  });

  const reader = child.stdout.getReader();

  const decoder = new TextDecoder();

  let output = '';

  while (!output.includes('ready\n')) {
    const chunk = await reader.read();

    if (chunk.done) {
      throw new Error('the capture ended before it listened');
    }

    output += decoder.decode(chunk.value);
  }

  const acted = await act();

  await child.stdin.write('stop\n');
  await child.stdin.end();

  while (true) {
    const chunk = await reader.read();

    if (chunk.done) {
      break;
    }

    output += decoder.decode(chunk.value);
  }

  await child.exited;

  return { seen: z.array(FrameSchema).parse(JSON.parse(output.replace('ready\n', ''))), acted };
}
