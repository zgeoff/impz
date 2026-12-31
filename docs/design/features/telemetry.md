# Finishing telemetry

Have [telemetry](../../../services/daemon/src/features/telemetry/DESIGN.md) follow the core's log
and take the samples itself. Maintain current behaviour only in that `DESIGN.md`, which also has the
"Done when" list with the tests to write.

## What changes

| Today                                                                          | After this work                                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| The export hears events as they happen, and one that it missed is lost         | It follows the log from a stored position                                       |
| The sleeps of a shutdown are exported while impd stops                         | The next start exports them, from the log                                       |
| `imps/imps/resource-sampler.ts` looks at each VM                               | The feature's own loop does. Delete that file                                   |
| An imp's totals start again when impd does, and `since` is the time they began | They count from the start of the VM, and `since` goes                           |
| The sampler's looks also find dead VMs and faults of the host's kernel         | Each part that acts on one reads the host itself, which the import check proves |
| Events and operations counts `imp.events.dropped`                              | The export counts each event that it can't read                                 |
| The composition root hands in a function for each gauge                        | Each part answers `listGauges`                                                  |
| The event of a restore has no steps, so its span has no children               | It has the steps up to the swap, where the span ends                            |

The stored position needs a table, and so a migration.

## The code

```ts
// features/telemetry
export interface TelemetryDeps {
  readonly imps: Pick<Imps, 'listImps' | 'readUsage' | 'readHostMemory'>;
  readonly files: Pick<Files, 'readDiskUse'>;
  readonly events: Pick<Core['events'], 'read' | 'follow'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly nowMs: () => number;
  readonly log: Log;

  // the whole list, for listGauges
  readonly parts: readonly SharedAnswers[];

  // adapters over the OpenTelemetry API; null while no endpoint is set
  readonly collector: Collector | null;
}

type Labels = Gauge['labels'];

export interface Collector {
  readonly count: (metric: string, by: number, labels: Labels) => void;
  readonly record: (metric: string, value: number, labels: Labels) => void;

  // asks "read" at each export; returns how to end that
  readonly observe: (read: () => Promise<readonly Gauge[]>) => () => void;
  readonly writeSpan: (span: Span) => void;
}

export interface Span {
  readonly name: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly Omit<Span, 'attributes' | 'children'>[];
}

interface TelemetryTables {
  readonly own: {
    // one row: how far the export has read the log
    readonly event_positions: { readonly id: 'export'; readonly position: EventPosition };
  };
  readonly perImp: Record<never, never>;
}

// the field "resources" of an imp, in this feature's `public.ts`
export interface ImpResources {
  readonly wakeCount: number; // Imp.wakes
  readonly awakeMs: number;

  // left out until this VM has been seen, and when it is gone
  readonly sample?: {
    readonly measuredAt: Date;

    // of one core, between the last two looks; left out after the first
    readonly cpuPercent?: number;
    readonly cpuThrottledMs: number;
    readonly netRxBytes: number; // what the guest received
    readonly netTxBytes: number;
  };
}
```

- It declares `impFields` with the one name `resources`, the loop `resources`, `afterImps` and
  `open`. It has no hook, procedure, route, warning or part of an imp's copy, so a move or a restore
  takes no samples along.
- Gauges of other parts come from their `listGauges`, such as the watchdog's
  `imp.host.reboot_needed`. A metric that two parts give fails a test of the feature list.
- The composition root makes the collector before anything else and closes it last, as
  [start and stop](../core/start-and-stop.md) says.

## Looking at each VM

```ts
const lookAt = async (imp: Imp) => {
  const now = imp.vmID === null ? null : await deps.imps.readUsage(imp.vmID);

  if (now === null || imp.vmID === null) {
    seen.delete(imp.id);

    return;
  }

  const last = seen.get(imp.id);
  const atMs = deps.nowMs();

  // the first look at a VM only sets where to count from
  const delta = last?.vmID === imp.vmID ? readDelta(last.usage, now, atMs - last.atMs) : null;

  seen.set(imp.id, { vmID: imp.vmID, atMs, usage: now, cpuPercent: delta?.cpuPercent ?? null });

  if (delta !== null) {
    countDelta(delta);
  }
};
```

- The loop runs it every 5 seconds, for every imp of `listImps('all')` that runs, since a hidden
  helper uses the host's CPU too. It takes no turn and counts as no use. It forgets each imp that is
  no longer in the list.
- [`VmCounters`](../contract/core/imps.ts) counts from the start of the VM, so an imp's totals
  survive a restart of impd. The exported counters go on from the first look, and never jump by what
  an adopted VM had used before.
- Only this loop looks, and it never overlaps itself, so no late answer about an earlier VM replaces
  the numbers of a later one. `impFields.read` leaves `sample` out when the `vmID` it saw isn't the
  imp's.
- A count that is lower than the last is a new count, and its whole value is new.

## Following the log

```ts
const exportEvents = async (from: EventPosition) => {
  let after = from;

  for (;;) {
    const page = await deps.events.read(after, 500);

    if (isRefused(page)) {
      return startAtEnd(); // the log was cut past us, or the database was put back
    }

    for (const event of page.events) {
      exportEvent(event);
    }

    after = page.next;
    await storePosition(after);

    if (page.events.length === 0) {
      return after;
    }
  }
};
```

- One pass runs at a time. `events.follow` asks for the next one, and `open` for the first, so a
  long log doesn't delay the start. The sleeps of a shutdown are exported by the next start.
- When the export is first turned on, it starts at the end of the log. When it is off, `afterImps`
  removes the stored position.
- A span ends at the event's `atMs`, and starts `durationMs` before it.
- An event that this release can't read is counted in `imp.events.dropped`, and the pass goes on.

### The two event bodies that it reads

The core logs each fact of an imp's life under a word of its own, such as `woke`, with an
`ImpChangeBody`. It logs `GovernorDecision` with a `MemoryDecisionBody` when it admits, refuses or
makes room. Both are in [`core.ts`](../contract/core/core.ts). Every other key of a body is ignored.
A body that doesn't parse is one that this release can't read.

## What the export reads from the core

| Metric                           | From                                                     |
| -------------------------------- | -------------------------------------------------------- |
| `imp.lifecycle.transitions`      | the kind of each event about an imp's life               |
| `imp.lifecycle.duration`         | such an event with a `durationMs` and a span             |
| `imp.governor.decisions`         | `GovernorDecision`                                       |
| `imp.events.dropped`             | this feature; its label `ev` is the kind, or `unknown`   |
| `imp.imps`                       | `listImps('all')`                                        |
| `imp.ram.used`, `imp.ram.budget` | `usedMib` and `totalMib` of `readHostMemory`             |
| `imp.disk.used`                  | the sum of `readDiskUse().imps`; absent before the first |
| `imp.host.reboot_needed`         | the watchdog                                             |

Every metric keeps its name, its unit and its labels.

Each metric that somebody may alert on has a fault behind it that an agent reads and ends through
the API. Those faults are the [warnings](./host-upkeep.md#health-and-warnings) `WORK_PARKED`,
`DISK_LOW` and `HOST_NEEDS_REBOOT`. Nothing that waits for somebody is reported only by a line in
impd's log.

## What can arrive in the middle

| Event                        | Samples                                        | The export                                                                  |
| ---------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------- |
| impd is killed               | gone; the totals come back with the first look | goes on from the stored position; the last page may count twice             |
| the VM is replaced           | the new `vmID` counts from its own first look  | nothing                                                                     |
| the collector doesn't answer | nothing                                        | the library drops what it can't send; impd waits for it only 5 s, at a stop |
| the database is put back     | nothing                                        | the position is refused, and the export starts at the end                   |
| a gauge can't be read        | nothing                                        | that gauge is absent from the pass, and the others are sent                 |

## Tests that keep today's behaviour

- A slow look never replaces a later VM's numbers: "#readVmUsage leaves a later boot alone when a
  look at an earlier boot finishes after it started counting".
- An adopted VM's earlier use isn't exported as new: "#startCounting takes a new baseline for a VM,
  though its tap holds earlier traffic".

## Builder decides

- the 500 events of a page, and how `collector` maps to the library

## Accepted risks

- A kill between an export and its stored position counts up to 500 events twice. A graph shows a
  small step at the time of the restart.
