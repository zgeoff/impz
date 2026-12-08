import type { JailUser } from '../backends/firecracker/create-jails';
import type { WakeParams } from './wake-params';

// The memory of a fork opens the source's disk and socket, which only a jail's placeholder in a
// namespace keeps from the source's live files. The wake that recovery resumes meets the settings
// that impd restarted with, so the launch checks them again. Returns the jail it checked.
export function requireForkSandbox(
  params: Pick<WakeParams, 'fork' | 'impId'>,
  jail: JailUser | null,
  netns: string | null,
): JailUser | null {
  if (params.fork !== null && (jail === null || netns === null)) {
    const missing = jail === null ? 'no jail' : 'no namespace';

    throw new Error(
      `the memory of a fork restores only in a jail and a namespace, and imp ${params.impId} has ${missing}`,
    );
  }

  return jail;
}
