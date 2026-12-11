# Imp isolation

When the user runs a workload as root, that root belongs to the imp’s Linux kernel. On a Linux host,
impd runs the kernel in a Firecracker microVM and by default confines Firecracker in a jail with its
own Linux identity and cgroup. Inside the imp, the guest agent runs outside the workload container
so it can still manage the imp after a workload breaks its own files or processes. impd sets up the
host boundary for a jailed launch from saved memory as well as for a cold boot.

```mermaid
flowchart TB
    subgraph Host[Linux host]
        subgraph HostContainer[Host container]
            Impd[impd]
            subgraph Jail[Firecracker jail]
                Firecracker[Firecracker]
            end
        end
        subgraph Imp[Imp kernel]
            Agent[Guest agent]
            subgraph Workload[Workload container]
                Init[Workload init]
                Docker[Optional guest Docker]
            end
        end
    end
    Impd -->|Control socket| Firecracker
    Firecracker -->|Virtual hardware| Imp
    Impd -->|Virtual socket| Agent
    Agent -->|Private socket| Init
```

The jail gives Firecracker a restricted filesystem root and a numeric user and group ID. A cgroup is
the kernel’s way to account for, limit and stop a set of processes together.

For what the guest can reach over its network, see [Guest networking](network/guest-networking.md).
For who can ask impd to cross a boundary on their behalf, see
[Authorization](access/authorization.md).

## Host container

The Linux deployment gives impd the host data mount, read-only configuration and selected host
devices for virtualization, networking and optional storage and memory support. The container runs
with a private cgroup namespace, an explicit capability list and a syscall filter that allows the
jailer to change its root. impd needs mount and network administration to set up the VM, so treat
the host container as trusted infrastructure. Keep the host Docker socket and mounts that expose it
out of the container. Bootstrap and upgrade require the deployed image’s `no-docker` host contract.

Docker runs build instructions and pulls their dependencies inside a builder imp. impd refuses
public update calls for builder imps and chooses where to store the image it reads back as a stream.
Keep host paths out of the builder interface.

## Firecracker jail

The imp record reserves a numeric ID unique in the host database for both the jail user and group.
On jailed launches, impd uses that identity for Firecracker and its virtual network interface, so
Firecracker can run without effective capabilities. Firecracker’s threads run under their own
syscall filter. When impd builds a boot template in a jail, it uses a reserved identity and a
separate work area.

impd refuses allocation when the ID pool runs out. On destroy, keep the record until jail cleanup
succeeds, because the next imp can reuse the ID. With the jail’s dedicated user ID, impd tries to
kill the cgroup’s processes and checks for survivors by user ID. A surviving process blocks cleanup,
and a remaining mount blocks recursive deletion, which could reach the imp’s backing files.

impd rebuilds the jail root to avoid following paths the previous Firecracker process left there.
The jail maps the imp’s data and snapshot directories at the paths Firecracker expects. The mounts
are private so changes to the mount tree stay on their side of the boundary. The binds disable
device access through device nodes and the effects of setuid bits. impd grants write access to the
guest disk and to files Firecracker needs to write while retaining control of the directories that
name them. Shared boot files and snapshot inputs mounted for restore are read-only. Before it starts
or resumes a newly launched VM, impd takes back the directory where Firecracker opens its sockets.
Keep the entry check after taking back the directory, so Firecracker cannot add an entry while impd
checks which sockets and files it can trust.

impd refuses to load a memory fork unless the launched VM has a jail and the network lease supplies
a namespace. Check the launched VM’s identity at load time, because the daemon setting can change
after launch. Firecracker opens the disk path stored in the snapshot, so the jail puts a disk-sized
placeholder at the source’s path and impd switches the drive to the fork’s own disk before resume.
Keep that placeholder outside the bound directories. impd refuses to create it where creation would
reach the real host directory.

## Host cgroups

For jailed launches, impd starts the jailer in the imp’s cgroup so teardown can kill the group. impd
refuses a jailed launch if it cannot set up that cgroup. When that blocks a wake, impd leaves the
imp asleep with its saved memory. `IMP_JAILER=false` permits unjailed starts, including on hosts
where cgroup setup is unavailable.

CPU delegation is required for that cgroup setup. With the memory controller delegated too, impd
caps host memory above the guest’s RAM to leave room for Firecracker and I/O, disables swap for the
group and enables group OOM kills. The page handler used for huge-page restores runs outside the
chroot, under the jail identity and in the same cgroup on a jailed launch. It gets the memory file
through a descriptor impd opens read-only. Keep the group in place when lifting the CPU quota for
snapshot work, so cleanup can still reach its processes.

## Workload container

The guest agent keeps its own root and starts the workload init, which runs as PID 1 in the
workload’s own mount, PID and cgroup namespaces. The workload runs on the user disk with its own
device entries and runtime mounts. It gets a read-only view of the system drive without the agent’s
runtime mounts, so deleting a device entry or unmounting the system drive inside the workload leaves
the agent’s copies in place. The workload init keeps its control socket out of the processes it
starts so they cannot issue launch commands or forge exits through an inherited descriptor.

Docker inside the workload uses the guest kernel and the cgroups delegated to the workload. Its
socket grants control over the Docker daemon in that imp. Keep ordinary exec, workload file access
and guest Unix socket paths rooted in the workload, including for root callers. The agent needs a
live workload init to start workload commands and an open workload root to access files. Outer exec
runs a root command in the guest agent’s environment. impd requires host-wide `manage` authority and
refuses exec tickets for this path. The agent requires a cgroup for each outer exec under a shared
memory limit.
