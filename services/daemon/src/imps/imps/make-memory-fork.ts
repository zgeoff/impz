import { isDeepStrictEqual } from 'node:util';
import type { HeldRecord } from '../../core/turns/types';
import { GUEST_LINK } from '../../host-net/leases/guest-link';
import type { SlotLease } from '../../platform/db/slot-lease';
import { writeGuestLink } from '../../platform/db/write-guest-link';
import {
  buildAgentOutdatedApiError,
  buildInvalidStateError,
} from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { isAgentError } from '../../vm/agent-client/is-agent-error';
import { sendServicesList } from '../../vm/agent-client/send-services-list';
import { requireFeature } from '../../vm/sleep/require-feature';
import { buildSnapshotIdentity, encodeSnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { buildPlacement } from './build-placement';
import { dialImpAgent } from './dial-imp-agent';
import { findImpHandle } from './find-imp-handle';
import type { ImpContext } from './imp-context';
import type { ImpVmOps } from './imp-vm-ops';
import { readPluggedMib } from './read-plugged-mib';
import { readSleepRamMib } from './read-sleep-ram-mib';
import { writeForkedSourceFailure } from './write-forked-source-failure';

const SERVICES_FOR_FORK_MS = 1000;
const MEMORY_FORK_TRIGGER = 'memory fork';

export interface MemoryFork {
  // refuses a fork that cannot run, before anything changes; the source's lock is held
  readonly require: (source: HeldRecord) => Promise<void>;

  // forks the running source's memory and disk into the fork, a `creating` imp that sleeps after;
  // the locks of both imps are held
  readonly run: (source: HeldRecord, fork: HeldRecord) => Promise<void>;
}

export function makeMemoryFork(
  context: ImpContext,
  ops: Pick<ImpVmOps, 'withSleepSlot' | 'updateState'>,
): MemoryFork & { readonly writeFailure: (source: HeldRecord, error: unknown) => Promise<void> } {
  const requireForkable = async (source: HeldRecord): Promise<SlotLease> => {
    if (source.state !== 'running') {
      throw buildInvalidStateError(source.state, ['running'], 'fork the memory of');
    }

    if (context.vms.forks === null) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message:
          'this host does not fork memory: IMP_MEMORY_FORKS is off, or guests run without a jail or a namespace',
      });
    }

    const lease = await context.guestNetwork.readImpLease(source.id);

    if (!isForkableLease(lease)) {
      throw new ImpdError('PRECONDITION_FAILED', {
        message: `imp ${source.name} cannot fork its memory: its guest does not run on an open namespace lease with the shared link`,
      });
    }

    try {
      requireFeature(context.findPaths(source.id), 'reidentify');
    } catch (error) {
      throw isAgentError(error, 'AGENT_OUTDATED')
        ? buildAgentOutdatedApiError(error.message)
        : error;
    }

    return lease;
  };

  return {
    writeFailure: async (source, error) => {
      const handle = findImpHandle(source);

      if (handle !== null) {
        await writeForkedSourceFailure(
          { context, updateState: ops.updateState },
          source,
          handle,
          error,
        );
      }
    },
    require: async (source) => {
      await requireForkable(source);

      const handle = findImpHandle(source);

      if (handle === null) {
        throw new Error(`imp ${source.name} is running without a VM`);
      }

      const pluggedMib = await readPluggedMib(context, source, handle);

      await context.diskBudget.requireRoom(buildMemFileBytes(source, pluggedMib));
    },
    run: async (source, fork) => {
      const lease = await requireForkable(source);

      const forks = context.vms.forks;
      const handle = findImpHandle(source);

      if (forks === null || handle === null) {
        throw new Error(`imp ${source.name} lost its VM before the fork`);
      }

      const paths = context.findPaths(source.id);

      const pluggedMib = await readPluggedMib(context, source, handle);
      const readRamMib = await readSleepRamMib(context, source);

      const ramMib = readRamMib ?? 0;

      const services = await sendServicesList(
        dialImpAgent(context.vms, source),
        SERVICES_FOR_FORK_MS,
      ).catch(() => null);

      const base = await context.sleepMemory.readBase(source.id);

      const booted = readVmIdentity(paths);
      const isElasticOnPages = booted?.hugePages === '2M' && source.maxMemoryMib > source.memoryMib;

      // The fork's guest wakes with its own sessions from the source's boot dropped, so the meta
      // carries none.
      const encoded = encodeSnapshotMeta({
        ...buildSnapshotIdentity(booted, context.identity),
        createdAt: 0,
        memoryMib: source.memoryMib,
        ramMib,

        // a guest on the pool saves 0 too: its wake charges its maximum where no size is saved
        ...((pluggedMib > 0 || isElasticOnPages) && { pluggedMib }),
        ...(services !== null && { services }),
      });

      const { createdAt: _createdAt, ...meta } = encoded;

      await writeGuestLink(context.db, fork.id, lease.link);

      // the room stays reserved until the fork has written its memory, so a sleep or a second fork
      // that checks the disk meanwhile counts it
      try {
        await context.diskBudget.withRoom(buildMemFileBytes(source, pluggedMib), () =>
          ops.withSleepSlot(() =>
            forks.forkVm(handle, {
              ...buildPlacement(source),
              forkId: fork.id,
              forkJailUid: fork.jailUid,
              ...(base !== null && {
                base: { artifactId: base.artifact.id, storageKey: base.artifact.storageKey },
              }),
              ...(pluggedMib > 0 && { pluggedMib }),
              trigger: MEMORY_FORK_TRIGGER,
              meta,
            }),
          ),
        );
      } catch (error) {
        await writeForkedSourceFailure(
          { context, updateState: ops.updateState },
          source,
          handle,
          error,
        );

        throw error;
      }

      // the snapshot reset the source's vsock connections
      context.inners.forget(source.id);
    },
  };
}

// A fork keeps the guest's link, so the fork's first wake attaches to a lease whose link is the
// one in the memory.
function isForkableLease(lease: Readonly<SlotLease> | null): lease is SlotLease {
  if (lease === null || lease.state !== 'open' || lease.attachment.kind !== 'netns') {
    return false;
  }

  const link = lease.link;

  return (
    isDeepStrictEqual(link, GUEST_LINK) ||
    isDeepStrictEqual(link, { ...GUEST_LINK, ip6: null, gateway6: null })
  );
}

const MIB = 1024 * 1024;

// the memory file is written in full before its holes are dug
function buildMemFileBytes(source: Pick<HeldRecord, 'memoryMib'>, pluggedMib: number): number {
  return (source.memoryMib + pluggedMib) * MIB;
}
