# Metrics, traces, samples and logs

What does impd tell a collector about itself, and what does each running imp use?

This is a sketch. Telemetry only reads. The core writes what happened to its log of events, and this
feature follows that log and looks at each VM every 5 seconds. Nothing calls it back, so impd works
the same when it is off.

```ts
const usage = telemetry.readUsage(imp);
// { cpuPercent: 42, cpuMs: 91_300, throttledMs: 0, receivedBytes: 18_204, sentBytes: 5_120 }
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
  readonly now: () => number;

  // from the feature list: gauges of other parts, by metric
  readonly gauges: Readonly<Record<string, () => number>>;

  // adapters over the OpenTelemetry API; null while no endpoint is set
  readonly collector: Collector | null;
}

export interface Collector {
  readonly count: (metric: string, by: number, labels: Labels) => void;
  readonly record: (metric: string, value: number, labels: Labels) => void;
  readonly observe: (read: () => Promise<readonly Gauge[]>) => () => void;
  readonly writeSpan: (span: Span) => void;
}

export interface Telemetry extends Feature {
  // null until this VM has been seen twice, or when it is gone
  readonly readUsage: (imp: Imp) => ImpUsage | null;
}

export interface ImpUsage extends VmUsage {
  readonly cpuPercent: number; // of one core, over the last look
}
```

- The imps API gets `readUsage` through the feature list, for the `resources` of an imp.
- The one table, `event_positions`, is its own: how far the export has read the log.
- There is no hook, no procedure and no part of an imp's copy. A move or a restore takes no samples
  along.
- The composition root starts the export before anything else and ends it last, as
  [start and stop](../core/start-and-stop.md) says. The library is loaded only when
  `OTEL_EXPORTER_OTLP_ENDPOINT` is set.

## Looking at each VM

```ts
const lookAt = async (imp: Imp) => {
  const now = imp.vmID === null ? null : await needs.imps.readUsage(imp.vmID);

  if (now === null || imp.vmID === null) {
    seen.delete(imp.id);

    return;
  }

  const last = seen.get(imp.id);
  const atMs = needs.now();

  // the first look at a VM only sets where to count from
  const delta = last?.vmID === imp.vmID ? readDelta(last.usage, now, atMs - last.atMs) : null;

  seen.set(imp.id, { vmID: imp.vmID, atMs, usage: now, cpuPercent: delta?.cpuPercent ?? null });

  if (delta !== null) {
    countDelta(delta);
  }
};
```

- A loop named `resources` runs it every 5 seconds, for every imp that runs. It asks for `'all'`,
  since a hidden helper uses the host's CPU too. It takes no turn and counts as no use.
- [`VmUsage`](../core/drivers.md) counts from the start of the VM, so the totals of an imp survive a
  restart of impd. The exported counters go on from the first look, and never jump by what an
  adopted VM had used before.
- Only this loop looks, and it never overlaps itself, so no late answer about an earlier VM replaces
  the numbers of a later one. `readUsage` checks the imp's `vmID` before it answers.
- A count that is lower than the last is a new count, and its whole value is new.
- Received bytes are what the guest received. The driver turns the host's view round.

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

- One pass runs at a time. `events.follow` asks for the next one, and `afterImps` for the first. So
  the sleeps of a shutdown are exported by the next start.
- When telemetry is first turned on, it starts at the end of the log. When it is off, the start
  removes the stored position.
- A span has the times that the event gives, and not the time of the export.
- An event that this release can't read is counted in `imp.events.dropped`, and the pass goes on.

## What is exported

| Metric                                | Kind and unit  | Label       | From                                            |
| ------------------------------------- | -------------- | ----------- | ----------------------------------------------- |
| `imp.lifecycle.transitions`           | counter        | `reason`    | events                                          |
| `imp.lifecycle.duration`              | histogram, ms  | `reason`    | events with a duration                          |
| `imp.governor.decisions`              | counter        | `decision`  | events of [host memory](../core/host-memory.md) |
| `imp.events.dropped`                  | counter        | `ev`        | this feature                                    |
| `imp.imps`                            | gauge          | `state`     | `listImps('all')`                               |
| `imp.ram.used`, `imp.ram.budget`      | gauge, MiB     | none        | `readHostMemory()`                              |
| `imp.disk.used`                       | gauge, bytes   | none        | `readDiskUse()`; absent before the first        |
| `imp.host.reboot_needed`              | gauge, 0 or 1  | none        | `gauges`, given by the watchdog                 |
| `imp.cpu.usage`                       | gauge, cores   | none        | the last pass                                   |
| `imp.cpu.utilization`                 | histogram, %   | none        | each look                                       |
| `imp.cpu.throttled`, `imp.awake.time` | counter, s     | none        | each look                                       |
| `imp.network.io`                      | counter, bytes | `direction` | each look                                       |

- **A label comes from a closed set.** The name or ID of an imp is never one, so the number of
  series stays bounded. Only a span carries the imp's name, its trigger and why it booted cold.
- The spans are `imp.boot`, `imp.wake`, `imp.sleep` and `imp.restore`, with one child for each step.
  The step names and `durationMs` in an event's body are therefore a contract with this page. One
  test runs each kind of life change on the test daemon, and compares the spans.
- A metric that the operator may alert on has a fault behind it that an agent can read:
  `WORK_PARKED`, `DISK_LOW` and `HOST_NEEDS_REBOOT` are [warnings](./host-upkeep.md#warnings), with
  what ends them.

## Logs

- impd writes one line for each record to standard output: the level, `impd.<part>`, `imp=<name>`
  when it is about one, and the message with its line breaks escaped.
- A part gets a logger with its own name among its needs. The core puts the imp's name on every line
  that is written inside a turn. Work that outlives the turn that asked for it, such as booting a
  template, clears the name.
- The log never holds the value of a secret, the body of a request or the output of a guest.
- The log isn't in the API. Whatever an agent must act on is a refusal, the error of an operation,
  an event or a warning. A line in the log alone tells of nothing that waits for anyone.

## What can arrive in the middle

| Event                        | Samples                                        | The export                                                                  |
| ---------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------- |
| impd is killed               | gone; the totals come back with the first look | goes on from the stored position; the last page may count twice             |
| the VM is replaced           | the new `vmID` counts from its own first look  | nothing                                                                     |
| the collector doesn't answer | nothing                                        | the library drops what it can't send; impd waits for it only 5 s, at a stop |
| the database is put back     | nothing                                        | the position is refused, and the export starts at the end                   |
| a gauge can't be read        | nothing                                        | that gauge is absent from the pass, and the others are sent                 |

## Behaviour kept and changed

| Behaviour                                                   | Here                                     | Test                                                                                                       |
| ----------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| the names, units and labels of the metrics                  | kept                                     | `start-imp-telemetry.test.ts`                                                                              |
| a slow look never replaces a later VM's numbers             | kept, by one loop and `vmID`             | "#readVmUsage leaves a later boot alone when a look at an earlier boot finishes after it started counting" |
| an adopted VM's earlier use isn't exported as new           | kept                                     | "#startCounting takes a new baseline for a VM, though its tap holds earlier traffic"                       |
| an imp's totals start again when impd does                  | changed: they count from the VM's start  | the builder writes "it keeps an imp's totals over a restart of impd"                                       |
| the sleeps of a shutdown are exported while impd stops      | changed: at the next start, from the log | the builder writes "it exports the sleeps of the last stop"                                                |
| finding dead VMs and kernel faults uses the sampler's looks | dropped: their owners read the host      | the import check                                                                                           |

## Builder decides

- the 500 events of a page, how `collector` maps to the library, and the names of the areas in the
  log

## Accepted risks

- A kill between an export and its stored position counts up to 500 events twice. A graph shows a
  small step at the time of the restart.

## Done when

- [ ] "it exports the sleeps of the last stop"
- [ ] "it keeps an imp's totals over a restart of impd", and exports no jump
- [ ] "it writes a span for each kind of life change, with a child for each step"
- [ ] "it puts no name of an imp on a metric" reads every label of a busy test daemon
- [ ] "it goes on after an event that it can't read"
- [ ] "it starts at the end of a log that was cut"
- [ ] "it loads no exporter without an endpoint"
- [ ] impd's own suites pass with telemetry left out of the feature list.
