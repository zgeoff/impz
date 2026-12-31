# What does impd tell a collector about itself?

Read this before you add, rename or relabel a metric or a span, or to find out where a number on a
graph comes from.

impd sends metrics and traces over OTLP HTTP when you set `OTEL_EXPORTER_OTLP_ENDPOINT`. It loads
the exporter's library only then. Without an endpoint it exports nothing. The API shows the
`resources` of an imp either way.

This feature only reads. The composition root hands it impd's live events, the five-second pass over
the running VMs, and a function for each gauge.

## Metrics

| Metric                      | Kind and unit  | Label       | From                                                                       |
| --------------------------- | -------------- | ----------- | -------------------------------------------------------------------------- |
| `imp.lifecycle.transitions` | counter        | `reason`    | each event that adds, changes or removes an imp                            |
| `imp.lifecycle.duration`    | histogram, ms  | `reason`    | each boot, wake, sleep and restore that has a duration                     |
| `imp.governor.decisions`    | counter        | `decision`  | each time the memory governor admits a start, refuses one or sleeps an imp |
| `imp.imps`                  | gauge          | `state`     | the imps on the host, with 0 for an empty state                            |
| `imp.ram.used`              | gauge, MiB     | none        | the governor's measure of the awake imps                                   |
| `imp.ram.budget`            | gauge, MiB     | none        | `IMP_RAM_BUDGET_MIB`                                                       |
| `imp.disk.used`             | gauge, bytes   | none        | the last pass over the disks                                               |
| `imp.host.reboot_needed`    | gauge, 0 or 1  | none        | 1 after a fault in the host's kernel, until the reboot                     |
| `imp.cpu.usage`             | gauge, cores   | none        | the VMs that the last pass counted, together                               |
| `imp.cpu.utilization`       | histogram, %   | none        | each VM that a pass counts, in percent of one core                         |
| `imp.cpu.throttled`         | counter, s     | none        | the time that CPU limits held imps back                                    |
| `imp.awake.time`            | counter, s     | none        | the time that imps ran, together                                           |
| `imp.network.io`            | counter, bytes | `direction` | `rx` or `tx`, as the guest sees it                                         |

[Events and operations](../events-and-operations/DESIGN.md) counts `imp.events.dropped` itself.

A pass counts what each VM used since impd last read its counters. The first pass over a VM only
sets where to count from, so that VM adds nothing to the CPU, awake time and network metrics yet.
Nor does a VM whose counters impd can't read in that pass.

Take every label from a closed set. The name or ID of an imp is never one, because each new value
starts another series in the collector.

## Spans

A boot, a wake, a sleep and a restore each write one span: `imp.boot`, `imp.wake`, `imp.sleep` and
`imp.restore`. It ends when impd logged the event, and starts the event's duration before that. Each
step in the event becomes a child, one after the other. The event of a restore has no steps. The
boot after it writes a span of its own.

Only a span has the name of its imp, in `imp.name`. It also has `imp.trigger` and
`imp.cold_boot_reason` when the event has them.

## Start and stop

impd starts the export before it opens the database, because a meter that is taken before the export
starts never sends anything. At a stop, the feature listens until the imps are asleep, so their
sleeps are exported too. After the database has closed, impd waits for the exporter to send what it
holds, up to 5 seconds for all the last steps together.

An event that the feature missed, such as one in the moment before a crash, is never exported.

## Done when

A ticked line names the test that proves it, with a path that starts in `services/daemon/`. An open
line in quotes is the title of a test to write, from the
[planned design](../../../../../docs/design/features/telemetry.md).

- [ ] "it exports the sleeps of the last stop"
- [ ] "it keeps an imp's totals over a restart of impd", and exports no jump
- [x] A boot, a sleep and a wake on the test daemon each write a span with a child for each step,
      and a restore writes a span: `it writes a span for each boot, sleep, wake and restore` in
      `src/features/telemetry/create-telemetry.test.ts`
- [ ] "it writes a span for each kind of life change, with a child for each step", which runs each
      kind on the test daemon
- [x] "it counts each decision about host memory", on the test daemon:
      `it counts each decision about host memory` in
      `src/features/telemetry/create-telemetry.test.ts`
- [x] "it puts no name of an imp on a metric" reads every label of a busy test daemon:
      `it puts no name of an imp on a metric` in `src/features/telemetry/create-telemetry.test.ts`
- [ ] "it goes on after an event that it can't read"
- [ ] "it starts at the end of a log that was cut"
- [x] "it loads no exporter without an endpoint", and an imp still has its `resources`:
      `it loads no exporter without an endpoint` in
      `src/features/telemetry/start-otlp-export.test.ts`, and
      `it shows what an imp uses while no endpoint is set` in
      `src/features/telemetry/create-telemetry.test.ts`
