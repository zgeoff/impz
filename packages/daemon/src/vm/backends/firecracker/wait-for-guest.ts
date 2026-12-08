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
    .with({ kind: 'parked' }, () => waitForParkedGuest(deps, paths))
    .with({ kind: 'claimed' }, () => waitForClaimedGuest(deps, paths))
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

// a restore's agent answers within tens of ms, so it is pinged often rather than on a cold boot's
// backoff
const RESTORE_PING_DELAY_MS = 5;

// Waits for the agent of a restored boot template, which answers only `ping` and `claim` until it
// is claimed, and sends it no `resumed`.
async function waitForParkedGuest(
  deps: Readonly<Pick<GuestWaitDeps, 'createClient'>>,
  paths: ImpVmPaths,
): Promise<GuestReady> {
  const timer = createMarks();

  const ping = await waitForAgent(createVsockDial(paths), {
    deadlineMs: VM_DEADLINES.agentMs,
    attemptMs: 200,
    maxDelayMs: RESTORE_PING_DELAY_MS,
    isParked: true,
  });

  timer.setMark('parked');

  const firecrackerVersion = await deps.createClient(paths.apiSocket).readVersion();

  return { firecrackerVersion, agentVersion: ping.version, timings: timer.marks };
}

// the claimed agent of a template restore gets this long to come up after its claim
const CLAIMED_AGENT_DEADLINE_MS = 10_000;

// Waits for the agent of a template to answer as itself, and reads what it reports of its boot.
async function waitForClaimedGuest(
  deps: Readonly<Pick<GuestWaitDeps, 'createClient'>>,
  paths: ImpVmPaths,
): Promise<GuestReady> {
  const timer = createMarks();

  const ping = await waitForAgent(createVsockDial(paths), {
    deadlineMs: CLAIMED_AGENT_DEADLINE_MS,
    maxDelayMs: RESTORE_PING_DELAY_MS,
    isParked: false,
  });

  timer.setMark('agent');

  const firecrackerVersion = await deps.createClient(paths.apiSocket).readVersion();

  timer.setMark('version');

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
