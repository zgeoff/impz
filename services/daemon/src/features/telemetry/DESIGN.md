# What does impd tell a collector about itself?

Read this before you add, rename or relabel a metric or a span, or to find out where a number on a
graph comes from.

impd sends metrics and traces over OTLP HTTP when you set `OTEL_EXPORTER_OTLP_ENDPOINT`. It loads
the exporter's library only then. Without an endpoint it exports nothing. The API shows the
`resources` of an imp either way.

This feature changes nothing about an imp. It follows impd's log of events, and stores how far it
has read. Every five seconds it passes over the running VMs, and asks the core what each has used
since its start. The core also gives it the log, and the figures for memory and disks.

A part that measures something else answers `listGauges`, and the export asks each part again every
time it sends. impd refuses to start when two parts give one metric. A gauge that can't be read is
absent from that export, and the others are sent.

## Metrics

| Metric                      | Kind and unit  | Label       | From                                                                       |
| --------------------------- | -------------- | ----------- | -------------------------------------------------------------------------- |
| `imp.lifecycle.transitions` | counter        | `reason`    | each event that adds, changes or removes an imp                            |
| `imp.lifecycle.duration`    | histogram, ms  | `reason`    | each boot, wake, sleep and restore that has a duration                     |
| `imp.governor.decisions`    | counter        | `decision`  | each time the memory governor admits a start, refuses one or sleeps an imp |
| `imp.events.dropped`        | counter        | `ev`        | each event that this release can't read, by its kind, or `unknown`         |
| `imp.imps`                  | gauge          | `state`     | the imps on the host, with 0 for an empty state                            |
| `imp.ram.used`              | gauge, MiB     | none        | the governor's measure of the awake imps                                   |
| `imp.ram.budget`            | gauge, MiB     | none        | `IMP_RAM_BUDGET_MIB`                                                       |
| `imp.disk.used`             | gauge, bytes   | none        | the last pass over the disks; absent until one has measured an imp's disk  |
| `imp.host.reboot_needed`    | gauge, 0 or 1  | none        | the watchdog: 1 after a fault in the host's kernel, until the reboot       |
| `imp.cpu.usage`             | gauge, cores   | none        | the VMs that the last pass counted, together                               |
| `imp.cpu.utilization`       | histogram, %   | none        | each VM that a pass counts, in percent of one core                         |
| `imp.cpu.throttled`         | counter, s     | none        | the time that CPU limits held imps back                                    |
| `imp.awake.time`            | counter, s     | none        | the time that imps ran, together                                           |
| `imp.network.io`            | counter, bytes | `direction` | `rx` or `tx`, as the guest sees it                                         |

A pass counts what each VM used since the pass before. The first pass over a VM only sets where to
count from, so that VM adds nothing to the CPU, awake time and network metrics yet. Nor does a VM
whose counters impd can't read in that pass.

The API shows an imp's `sample` once a pass has seen its VM, so for up to five seconds after a start
there is none. The `cpuPercent` in it comes with the second pass.

The API's totals of an imp, its throttled time and its traffic, count from when its guest answered
after the last boot or wake. The record of the VM's processes on disk holds what the host's counters
read then, so the totals go on after a restart of impd. What the VM used while impd was down is in
them, and in no metric. When a counter starts again while impd is down, its total loses what it held
before.

Take every label from a closed set. The name or ID of an imp is never one, because each new value
starts another series in the collector.

## Spans

A boot, a wake, a sleep and a restore each write one span: `imp.boot`, `imp.wake`, `imp.sleep` and
`imp.restore`. The span ends when impd logged the event, and starts earlier by the event's duration.
Each step in the event becomes a child, one after the other. The span of a restore ends when the
disk is swapped, so its steps are `stage`, `halt` and `swap`. The boot after it writes a span of its
own.

Only a span has the name of its imp, in `imp.name`. It also has `imp.trigger` and
`imp.cold_boot_reason` when the event has them.

## Following the log

The export reads the log a page at a time, and stores its position after each page. It starts from
that position when impd opens, and goes on each time that the log grows. So each start exports what
the last run left behind, such as the sleeps of its stop.

The exporter's library drops a span when too many wait to be sent. So after every 200 events the
export waits until the collector has their spans, or until the library gives up on them.

- The first start with an endpoint begins at the end of the log. A start without one removes the
  position, so what happens while the export is off is never exported.
- When the log no longer holds the position, the export goes on from the end of the log. That
  happens after a prune has passed the position, and after somebody puts an older database back.

If impd dies between an export and its stored position, the next start counts up to 200 events
twice. A graph then shows a small step at the time of the restart.

## Start and stop

impd starts the export before it opens the database, because a meter that is taken before the export
starts never sends anything. At a stop, the feature ends its reading before the imps go to sleep.
After the database has closed, impd waits for the exporter to send what it holds, up to 5 seconds
for all the last steps together.

## Done when

A ticked line names the test that proves it, with a path that starts in `services/daemon/`. An open
line in quotes is the title of a test to write, from the
[planned design](../../../../../docs/design/features/telemetry.md).

- [x] "it exports the sleeps of the last stop": `it exports the sleeps of the last stop` in
      `src/features/telemetry/create-telemetry.test.ts`
- [x] "it keeps an imp's totals over a restart of impd", and exports no jump:
      `it keeps an imp's totals over a restart of impd` in
      `src/features/telemetry/create-telemetry.test.ts`
- [x] "it writes a span for each kind of life change, with a child for each step", which runs each
      kind on the test daemon:
      `it writes a span for each kind of life change, with a child for each step` in
      `src/features/telemetry/create-telemetry.test.ts`
- [x] "it counts each decision about host memory", on the test daemon:
      `it counts each decision about host memory` in
      `src/features/telemetry/create-telemetry.test.ts`
- [x] "it puts no name of an imp on a metric" reads every label of a busy test daemon:
      `it puts no name of an imp on a metric` in `src/features/telemetry/create-telemetry.test.ts`
- [x] "it goes on after an event that it can't read": `it goes on after an event that it can't read`
      in `src/features/telemetry/create-telemetry.test.ts`
- [x] "it starts at the end of a log that was cut": `it starts at the end of a log that was cut` in
      `src/features/telemetry/create-telemetry.test.ts`
- [x] "it loads no exporter without an endpoint", and an imp still has its `resources`:
      `it loads no exporter without an endpoint` in
      `src/features/telemetry/start-otlp-export.test.ts`, and
      `it shows what an imp uses while no endpoint is set` in
      `src/features/telemetry/create-telemetry.test.ts`
