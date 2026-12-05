import { match } from 'ts-pattern';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import {
  buildAgentOutdatedError,
  buildAgentUnknownError,
  hasFeature,
} from '../agent-client/build-agent-outdated-error';
import {
  GROW_STEP_MIB,
  getRegionMib,
  getStructPageMib,
} from '../backends/firecracker/resolve-max-memory-mib';
import type { GuestMemory } from '../backends/firecracker/vm-runner';
import type { GrowRequest } from '../imps-contract/grow-request';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { MemoryHotplug } from '../runtime/vm-runtime';
import type { MemoryLimit } from './memory-limit';
import { pickGrowReason } from './pick-grow-reason';
import { getShrinkTargetMib, shrinkGuest } from './shrink-guest';
import { findSwapIn } from './swap-activity';
import type { SwapActivity } from './swap-activity';
import type { GrowReason, SwapSource } from './types';

const BACKOFF_MS = 60_000;
const RECLAIM_TIME_LIMIT_MS = 1000;
const STALL_MS = 2000;

// A window this long keeps one burst of swap-in from reading as steady swapping: at the default
// setting a single 3 MiB read stays under it, and the 12 minutes of one build imp that read back
// 400 MiB cross it.
const SWAP_WINDOW_MS = 20_000;

// Firecracker's balloon statistics count a plug at their next poll, at most 1 s after it lands, so
// a grow they still miss after this long stops holding back the next one.
const GROW_UNCOUNTED_MS = 3000;

export interface ElasticImp {
  readonly id: string;
  readonly name: string;
  readonly handle: VmHandle;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
  readonly agentVersion: string | undefined;
}

export interface MemoryControllerDeps {
  readonly listElastic: () => Promise<readonly ElasticImp[]>;
  readonly hotplug: MemoryHotplug;
  readonly isLocked: (id: string) => boolean;
  readonly isBusy: (id: string) => boolean;

  // A plug or an unplug runs under the imp's lifecycle lock, so a sleep never snapshots a guest
  // whose size is changing.
  readonly tryWhileRunning: (id: string, action: () => Promise<void>) => Promise<boolean>;
  readonly admitGrow: (request: GrowRequest) => Promise<boolean>;
  readonly releaseGrow: (id: string) => void;
  readonly limit: MemoryLimit;
  readonly readRamMib: (imp: ElasticImp) => Promise<number | null>;
  readonly setPluggedMib: (id: string, mib: number | null) => void;

  // How long a guest could give back a step before the controller unplugs it.
  readonly shrinkAfterMs: number;

  // A guest that swaps in faster than this, in MiB a second, grows a step; 0 turns it off.
  readonly swapInMibPerS: number;
  readonly swapActivity: SwapActivity;
  readonly now?: () => number;
  readonly sleep?: (durationMs: number) => Promise<void>;
}

interface ImpState {
  spareSinceMs: number | null;
  shrinkNotBeforeMs: number;
  growNotBeforeMs: number;
  change: { pluggedMib: number; sinceMs: number } | null;
  uncountedGrow: { totalMib: number; untilMs: number | null } | null;
  stalledAtMib: number | null;
  lowerTo: number | null;
  isRefused: boolean;
  isAgentOutdated: boolean;
  swapSource: SwapSource | 'none' | null;
  swapWindow: { mib: number; sinceMs: number } | null;
  swapping: { mibPerS: number; source: SwapSource } | null;
}

export interface MemoryController {
  readonly runTick: () => Promise<void>;
  readonly reclaimIdle: (excludeId: string | null) => Promise<number>;
}

export function createMemoryController(deps: MemoryControllerDeps): MemoryController {
  const now = deps.now ?? Date.now;

  const states = new Map<string, ImpState>();

  const readState = (imp: ElasticImp, memory: Readonly<GuestMemory>): ImpState => {
    const known = states.get(imp.id);

    if (known !== undefined) {
      return known;
    }

    const created: ImpState = {
      spareSinceMs: null,
      shrinkNotBeforeMs: 0,
      growNotBeforeMs: 0,
      change: null,
      uncountedGrow: null,
      stalledAtMib: null,
      lowerTo: null,
      isRefused: false,
      isAgentOutdated: false,
      swapSource: null,
      swapWindow: null,
      swapping: null,
    };

    states.set(imp.id, created);

    deps.limit.setGuestMib(
      imp.id,
      imp.memoryMib + Math.max(memory.pluggedMib, memory.requestedMib),
    );

    return created;
  };

  const applyLowerLimit = async (imp: ElasticImp, memory: Readonly<GuestMemory>): Promise<void> => {
    const state = readState(imp, memory);

    if (state.lowerTo === null || memory.requestedMib > memory.pluggedMib) {
      return;
    }

    const guestMib = imp.memoryMib + memory.pluggedMib;

    if (memory.pluggedMib > state.lowerTo) {
      return;
    }

    const ramMib = await deps.readRamMib(imp);

    if ((ramMib ?? guestMib) > guestMib) {
      return;
    }

    deps.limit.setGuestMib(imp.id, guestMib);

    state.lowerTo = null;
  };

  const sendLocked = (imp: ElasticImp, mib: number) =>
    deps.tryWhileRunning(imp.id, () => deps.hotplug.requestPluggedMib(imp.handle, mib));

  const growImp = async (
    imp: ElasticImp,
    memory: Readonly<GuestMemory>,
    reason: Readonly<GrowReason>,
  ) => {
    const state = readState(imp, memory);
    const cause = formatGrowReason(reason);

    const capMib = Math.min(
      getRegionMib(imp.memoryMib, imp.maxMemoryMib),
      imp.maxMemoryMib - imp.memoryMib,
    );

    const stepMib = Math.min(GROW_STEP_MIB, capMib - memory.pluggedMib);

    if (stepMib <= 0) {
      return;
    }

    if (!hasFeature(imp.agentVersion, 'elastic-memory')) {
      if (!state.isAgentOutdated) {
        const error =
          imp.agentVersion === undefined
            ? buildAgentUnknownError('elastic-memory')
            : buildAgentOutdatedError('elastic-memory');

        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('{cause}, not grown: {detail}', { cause, detail: error.detail });
      }

      state.isAgentOutdated = true;

      return;
    }

    const admitted = await deps.admitGrow({
      id: imp.id,
      name: imp.name,
      mib: stepMib + getStructPageMib(stepMib),
    });

    if (!admitted) {
      if (!state.isRefused) {
        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('{cause} ({availableMib} MiB free), and the RAM budget has no room to grow it', {
            cause,
            availableMib: String(memory.availableMib),
          });
      }

      state.isRefused = true;

      return;
    }

    state.isRefused = false;

    const pluggedMib = memory.pluggedMib + stepMib;

    // The host's memory limit rises before the plug, so the guest never takes memory the host has
    // not yet allowed it.
    const isRequested = await deps.tryWhileRunning(imp.id, async () => {
      deps.limit.setGuestMib(imp.id, imp.memoryMib + pluggedMib);

      await sendPlug(imp, memory, pluggedMib);
    });

    if (!isRequested) {
      deps.releaseGrow(imp.id);

      return;
    }

    state.lowerTo = null;

    // The guest kernel's struct pages for the plugged step can come out of the total it reports.
    state.uncountedGrow = {
      totalMib:
        Math.max(memory.totalMib, state.uncountedGrow?.totalMib ?? 0) +
        stepMib -
        getStructPageMib(stepMib),
      untilMs: null,
    };

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('{cause} ({availableMib} of {totalMib} MiB free), grew to {memoryMib} MiB', {
        cause,
        availableMib: String(memory.availableMib),
        totalMib: String(memory.totalMib),
        memoryMib: String(imp.memoryMib + pluggedMib),
      });
  };

  // A failed request to Firecracker may still have landed with its answer lost, so the guest's
  // requested size decides, and a guest that cannot be read counts as one where it landed.
  const sendPlug = async (imp: ElasticImp, memory: Readonly<GuestMemory>, pluggedMib: number) => {
    try {
      await deps.hotplug.requestPluggedMib(imp.handle, pluggedMib);
    } catch (error) {
      const seen = await deps.hotplug.readGuestMemory(imp.handle).catch(() => null);

      if (seen === null || seen.requestedMib === pluggedMib) {
        return;
      }

      deps.releaseGrow(imp.id);
      deps.limit.setGuestMib(imp.id, imp.memoryMib + memory.pluggedMib);
      throw error;
    }
  };

  const shrinkImp = async (imp: ElasticImp, memory: Readonly<GuestMemory>) => {
    const state = readState(imp, memory);
    const targetMib = getShrinkTargetMib(memory);

    state.spareSinceMs = null;

    if (!(await sendLocked(imp, targetMib))) {
      return;
    }

    state.lowerTo = targetMib;
    state.uncountedGrow = null;

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('memory to spare, shrinking to {memoryMib} MiB', {
        memoryMib: String(imp.memoryMib + targetMib),
      });
  };

  const stopUnplug = async (imp: ElasticImp, memory: Readonly<GuestMemory>) => {
    const state = readState(imp, memory);

    if (!(await sendLocked(imp, memory.pluggedMib))) {
      return;
    }

    state.change = null;
    state.lowerTo = memory.pluggedMib;

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('guest swapping in, shrink stopped at {memoryMib} MiB', {
        memoryMib: String(imp.memoryMib + memory.pluggedMib),
      });
  };

  const checkChange = async (imp: ElasticImp, memory: Readonly<GuestMemory>, atMs: number) => {
    const state = readState(imp, memory);

    if (memory.requestedMib < memory.pluggedMib && deps.swapActivity.isHolding(imp.id, atMs)) {
      await stopUnplug(imp, memory);

      return;
    }

    if (state.change?.pluggedMib !== memory.pluggedMib) {
      state.change = { pluggedMib: memory.pluggedMib, sinceMs: atMs };

      return;
    }

    if (atMs - state.change.sinceMs < STALL_MS) {
      return;
    }

    const isPlug = memory.requestedMib > memory.pluggedMib;

    if (!(await sendLocked(imp, memory.pluggedMib))) {
      return;
    }

    const guestMib = String(imp.memoryMib + memory.pluggedMib);

    state.change = null;
    state.lowerTo = memory.pluggedMib;

    if (!isPlug) {
      state.shrinkNotBeforeMs = atMs + BACKOFF_MS;

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('the guest could not unplug below {guestMib} MiB', { guestMib });

      return;
    }

    state.growNotBeforeMs = atMs + BACKOFF_MS;
    state.uncountedGrow = null;

    if (state.stalledAtMib === null) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('the guest could not plug past {guestMib} MiB', { guestMib });
    }

    state.stalledAtMib = memory.pluggedMib;
  };

  const resetSwapRate = (state: ImpState) => {
    state.swapWindow = null;
    state.swapping = null;
  };

  const logSwapSource = (imp: ElasticImp, state: ImpState, source: SwapSource | 'none') => {
    if (state.swapSource === source) {
      return;
    }

    const wasKnown = state.swapSource !== null;

    state.swapSource = source;

    if (source === 'swap-in' && !wasKnown) {
      return;
    }

    const detail = match(source)
      .with('swap-in', () => 'the guest sends a swap-in count again')
      .with('major-faults', () => 'no swap-in count from the guest, reading its major faults')
      .with('none', () => 'no swap-in count or major faults from the guest, so no grow on swapping')
      .exhaustive();

    getImpdLogger('imps').with({ imp: imp.name }).info('{detail}', { detail });
  };

  const trackSwapRate = (
    imp: ElasticImp,
    state: ImpState,
    memory: Readonly<GuestMemory>,
    atMs: number,
  ) => {
    const reading = findSwapIn(memory);
    const source = reading?.source ?? 'none';
    const isSourceKept = state.swapSource === null || state.swapSource === source;

    logSwapSource(imp, state, source);

    if (
      reading === null ||
      !isSourceKept ||
      state.swapWindow === null ||
      reading.mib < state.swapWindow.mib
    ) {
      resetSwapRate(state);

      state.swapWindow = reading === null ? null : { mib: reading.mib, sinceMs: atMs };

      return;
    }

    const elapsedMs = atMs - state.swapWindow.sinceMs;

    if (elapsedMs < SWAP_WINDOW_MS) {
      return;
    }

    const mibPerS = ((reading.mib - state.swapWindow.mib) * 1000) / elapsedMs;

    state.swapWindow = { mib: reading.mib, sinceMs: atMs };

    state.swapping =
      deps.swapInMibPerS > 0 && mibPerS > deps.swapInMibPerS
        ? { mibPerS, source: reading.source }
        : null;
  };

  const checkImp = async (imp: ElasticImp): Promise<void> => {
    const memory = await deps.hotplug.readGuestMemory(imp.handle);

    const state = readState(imp, memory);
    const atMs = now();

    deps.swapActivity.observe(imp.id, memory, atMs);
    deps.setPluggedMib(imp.id, memory.pluggedMib);

    if (memory.requestedMib !== memory.pluggedMib) {
      resetSwapRate(state);

      await checkChange(imp, memory, atMs);

      return;
    }

    state.change = null;

    if (memory.pluggedMib !== state.stalledAtMib) {
      state.stalledAtMib = null;
    }

    await applyLowerLimit(imp, memory);

    if (state.uncountedGrow !== null) {
      state.uncountedGrow.untilMs ??= atMs + GROW_UNCOUNTED_MS;

      if (memory.totalMib >= state.uncountedGrow.totalMib) {
        state.uncountedGrow = null;
      }
    }

    const held = state.uncountedGrow;
    const isGrowHeld = held !== null && held.untilMs !== null && atMs < held.untilMs;
    const isGrowAllowed = atMs >= state.growNotBeforeMs && !isGrowHeld;

    if (isGrowAllowed) {
      trackSwapRate(imp, state, memory, atMs);
    } else {
      resetSwapRate(state);
    }

    const reason = pickGrowReason(memory, state.swapping);

    if (reason !== null) {
      state.spareSinceMs = null;

      if (isGrowAllowed) {
        resetSwapRate(state);

        await growImp(imp, memory, reason);
      }

      return;
    }

    const isSpare =
      memory.pluggedMib - getShrinkTargetMib(memory) >= GROW_STEP_MIB &&
      atMs >= state.shrinkNotBeforeMs;

    if (!isSpare) {
      state.spareSinceMs = null;

      return;
    }

    state.spareSinceMs ??= atMs;

    if (
      atMs - state.spareSinceMs >= deps.shrinkAfterMs &&
      !deps.swapActivity.isHolding(imp.id, atMs)
    ) {
      await shrinkImp(imp, memory);
    }
  };

  return {
    runTick: async () => {
      const imps = await deps.listElastic();

      const seen = new Set(imps.map((imp) => imp.id));

      for (const id of states.keys()) {
        if (!seen.has(id)) {
          states.delete(id);
          deps.swapActivity.forget(id);
          deps.setPluggedMib(id, null);
        }
      }

      for (const imp of imps) {
        if (deps.isLocked(imp.id)) {
          continue;
        }

        try {
          await checkImp(imp);
        } catch {
          // a VM that is pausing or gone; the next tick looks again
        }
      }
    },
    reclaimIdle: async (excludeId) => {
      const imps = await deps.listElastic();

      const idle = imps.filter((imp) => imp.id !== excludeId && !deps.isBusy(imp.id));

      const shrinkIdleImp = async (imp: ElasticImp): Promise<number> => {
        const freed = { mib: 0 };

        await deps.tryWhileRunning(imp.id, async () => {
          const shrunk = await shrinkGuest(deps.hotplug, imp.handle, {
            timeLimitMs: RECLAIM_TIME_LIMIT_MS,
            ...(deps.sleep !== undefined && { sleep: deps.sleep }),
            now,
            isHeld: (guest) => {
              deps.swapActivity.observe(imp.id, guest, now());

              return deps.swapActivity.isHolding(imp.id, now());
            },
          });

          const afterMib = shrunk.pluggedMib;

          deps.setPluggedMib(imp.id, afterMib);

          const state = states.get(imp.id);

          if (state !== undefined && afterMib < shrunk.reachedMib) {
            state.lowerTo = afterMib;
            state.uncountedGrow = null;
          } else if (
            state !== undefined &&
            state.uncountedGrow !== null &&
            afterMib < shrunk.before.requestedMib
          ) {
            state.uncountedGrow.totalMib -= shrunk.before.requestedMib - afterMib;
          }

          // an unplug that the hold stopped leaves the limit to follow the size the guest holds
          if (
            state !== undefined &&
            state.lowerTo !== null &&
            shrunk.before.requestedMib < shrunk.before.pluggedMib &&
            afterMib >= shrunk.before.pluggedMib
          ) {
            state.lowerTo = afterMib;
          }

          freed.mib = Math.max(0, shrunk.reachedMib - afterMib);
        });

        return freed.mib;
      };

      const freed = await Promise.all(idle.map((imp) => shrinkIdleImp(imp).catch(() => 0)));

      return freed.reduce((sum, mib) => sum + mib, 0);
    },
  };
}

function formatGrowReason(reason: Readonly<GrowReason>): string {
  return match(reason)
    .with({ kind: 'low' }, () => 'memory low')
    .with(
      { kind: 'swapping', source: 'swap-in' },
      (swapping) => `guest swapping in ${swapping.mibPerS.toFixed(1)} MiB/s`,
    )
    .with(
      { kind: 'swapping', source: 'major-faults' },
      (faulting) => `guest major faulting ${faulting.mibPerS.toFixed(1)} MiB/s`,
    )
    .exhaustive();
}
