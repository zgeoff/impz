# Metrics, traces and samples

What does impd tell a collector about itself, and what does each running imp use?

Telemetry only reads. The core writes what happened to its log of events, and this feature follows
that log and looks at each VM every 5 seconds. The samples always run. The export runs only when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set, and its library is loaded only then.

```ts
const { resources } = await client.imps.get({ name: 'web' });
// { wakeCount: 12, awakeMs: 5_400_000, sample: { measuredAt: …, cpuPercent: 42,
//   cpuThrottledMs: 0, netRxBytes: 18_204, netTxBytes: 5_120 } }
```

## What it needs

```ts
// features/telemetry
export interface TelemetryNeeds {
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

// the field "resources" of an imp, in this feature's folder of the API contract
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
  const now = imp.vmID === null ? null : await needs.imps.readUsage(imp.vmID);

  if (now === null || imp.vmID === null) {
    seen.delete(imp.id);

    return;
  }

  const last = seen.get(imp.id);
  const atMs = needs.nowMs();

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
    const page = await needs.events.read(after, 500);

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

## What is exported

| Metric                                | Kind and unit  | Label       | From                                                     |
| ------------------------------------- | -------------- | ----------- | -------------------------------------------------------- |
| `imp.lifecycle.transitions`           | counter        | `reason`    | the kind of each event about an imp's life               |
| `imp.lifecycle.duration`              | histogram, ms  | `reason`    | such an event with a `durationMs` and a span             |
| `imp.governor.decisions`              | counter        | `decision`  | `GovernorDecision`                                       |
| `imp.events.dropped`                  | counter        | `ev`        | this feature; `ev` is the kind, or `unknown`             |
| `imp.imps`                            | gauge          | `state`     | `listImps('all')`, with 0 for an empty state             |
| `imp.ram.used`, `imp.ram.budget`      | gauge, MiB     | none        | `usedMib` and `totalMib` of `readHostMemory`             |
| `imp.disk.used`                       | gauge, bytes   | none        | the sum of `readDiskUse().imps`; absent before the first |
| `imp.host.reboot_needed`              | gauge, 0 or 1  | none        | the watchdog                                             |
| `imp.cpu.usage`                       | gauge, cores   | none        | the last pass                                            |
| `imp.cpu.utilization`                 | histogram, %   | none        | each look                                                |
| `imp.cpu.throttled`, `imp.awake.time` | counter, s     | none        | each look                                                |
| `imp.network.io`                      | counter, bytes | `direction` | each look; `rx` or `tx`, as the guest sees it            |

- **A label comes from a closed set.** The name or ID of an imp is never one, so the number of
  series stays bounded. Only a span carries `imp.name`, `imp.trigger` and `imp.cold_boot_reason`.
- The spans are `imp.boot`, `imp.wake`, `imp.sleep` and `imp.restore`, for the reasons `booted`,
  `woke`, `slept` and `restored`, with one child for each step. The span of a restore ends at its
  swap, and has the steps up to it. The boot after it has a span of its own.
- Each metric that somebody may alert on has a fault behind it that an agent reads and ends through
  the API: `WORK_PARKED`, `DISK_LOW` and `HOST_NEEDS_REBOOT` are
  [warnings](./host-upkeep.md#health-and-warnings). Nothing that waits for somebody is reported only
  by a line in impd's log.

## What can arrive in the middle

| Event                        | Samples                                        | The export                                                                  |
| ---------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------- |
| impd is killed               | gone; the totals come back with the first look | goes on from the stored position; the last page may count twice             |
| the VM is replaced           | the new `vmID` counts from its own first look  | nothing                                                                     |
| the collector doesn't answer | nothing                                        | the library drops what it can't send; impd waits for it only 5 s, at a stop |
| the database is put back     | nothing                                        | the position is refused, and the export starts at the end                   |
| a gauge can't be read        | nothing                                        | that gauge is absent from the pass, and the others are sent                 |

## Behaviour kept and changed

| Behaviour                                                   | Here                                                     | Test                                                                                                       |
| ----------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| the names, units and labels of the metrics                  | kept                                                     | `start-imp-telemetry.test.ts`                                                                              |
| a slow look never replaces a later VM's numbers             | kept, by one loop and `vmID`                             | "#readVmUsage leaves a later boot alone when a look at an earlier boot finishes after it started counting" |
| an adopted VM's earlier use isn't exported as new           | kept                                                     | "#startCounting takes a new baseline for a VM, though its tap holds earlier traffic"                       |
| an imp's totals start again when impd does                  | changed: they count from the VM's start, so `since` goes | the builder writes "it keeps an imp's totals over a restart of impd"                                       |
| the sleeps of a shutdown are exported while impd stops      | changed: at the next start, from the log                 | the builder writes "it exports the sleeps of the last stop"                                                |
| finding dead VMs and kernel faults uses the sampler's looks | dropped: their owners read the host                      | the import check                                                                                           |

## Builder decides

- the 500 events of a page, and how `collector` maps to the library

## Accepted risks

- A kill between an export and its stored position counts up to 500 events twice. A graph shows a
  small step at the time of the restart.

## Done when

- [ ] "it exports the sleeps of the last stop"
- [ ] "it keeps an imp's totals over a restart of impd", and exports no jump
- [ ] "it writes a span for each kind of life change, with a child for each step", which runs each
      kind on the test daemon
- [ ] "it counts each decision about host memory", on the test daemon
- [ ] "it puts no name of an imp on a metric" reads every label of a busy test daemon
- [ ] "it goes on after an event that it can't read"
- [ ] "it starts at the end of a log that was cut"
- [ ] "it loads no exporter without an endpoint", and an imp still has its `resources`
