import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import { VM_DEADLINES } from '../../../platform/process/vm-deadlines';
import { sendResumed } from '../../agent-client/send-agent-request';
import { waitForAgent } from '../../agent-client/wait-for-agent';
import type { ImpVmPaths } from '../../storage/vm-paths';
import { createVsockDial } from './create-vsock-dial';
import type { CreateFirecrackerClient } from './firecracker-client';
import { createMarks } from './setup-vm';
import { readUffdStats } from './start-uffd-handler';
import type { GuestExpectation, GuestReady } from './types';

interface GuestWaitDeps {
  readonly createClient: CreateFirecrackerClient;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly readFile: (path: string) => Buffer;

  // the version each booting VM's API reported while it was configured, by API socket
  readonly bootVersions: Map<string, string>;
}

// Waits until the agent of a booted or woken guest answers, and reads what it reports.
export function waitForGuest(
  deps: Readonly<GuestWaitDeps>,
  paths: ImpVmPaths,
  expect: GuestExpectation,
): Promise<GuestReady> {
  return match(expect)
    .with({ kind: 'boot' }, () => waitForBootedGuest(deps, paths))
    .with({ kind: 'wake' }, (wake) => waitForWokenGuest(deps, paths, wake.hasPageHandler))
    .exhaustive();
}

async function waitForBootedGuest(
  deps: Readonly<GuestWaitDeps>,
  paths: ImpVmPaths,
): Promise<GuestReady> {
  const timer = createMarks();

  const ping = await waitForAgent(createVsockDial(paths), {
    deadlineMs: VM_DEADLINES.agentMs,
  });

  timer.setMark('agent');

  const firecrackerVersion = deps.bootVersions.get(paths.apiSocket);

  invariant(firecrackerVersion !== undefined, `VM ${paths.impId} was never configured to boot`);

  deps.bootVersions.delete(paths.apiSocket);

  return {
    firecrackerVersion,
    agentVersion: ping.version,
    timings: timer.marks,
    guestSteps: Object.fromEntries(ping.bootSteps.map((bootStep) => [bootStep.name, bootStep.ms])),
    identityReset: ping.identityReset,
    bootId: ping.bootId,
  };
}

export async function waitForWokenGuest(
  deps: Readonly<Pick<GuestWaitDeps, 'createClient' | 'clock' | 'readFile'>>,
  paths: ImpVmPaths,
  hasPageHandler: boolean,
): Promise<GuestReady> {
  const timer = createMarks();

  // a ping sent while the guest resumes can hang: retry it soon. A wake that finds its memory file
  // cold can take 12 s to answer, and one that runs out of time boots cold and loses the memory
  const ping = await waitForAgent(createVsockDial(paths), {
    deadlineMs: VM_DEADLINES.agentMs,
    attemptMs: 200,
    clock: deps.clock,
  });

  timer.setMark('agent');

  await sendResumed(createVsockDial(paths), Date.now());

  const firecrackerVersion = await deps.createClient(paths.apiSocket).readVersion();

  timer.setMark('resumed');

  return {
    firecrackerVersion,
    agentVersion: ping.version,
    timings: timer.marks,
    bootId: ping.bootId,
    ...(hasPageHandler && { pageHandler: readUffdStats(paths, deps.readFile) }),
  };
}
