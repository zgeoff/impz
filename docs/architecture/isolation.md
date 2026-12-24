# Imp isolation

When you run a workload as root, you have root privileges within the imp’s Linux kernel. On a Linux
host, impd runs the kernel in a Firecracker microVM and by default confines Firecracker in a jail
with its own Linux identity and cgroup. The guest agent runs outside the workload container so it
can still manage the imp after the workload breaks its own files or processes. impd sets up the jail
both on cold boot and when it launches a VM from saved memory.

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

In the jail, Firecracker runs with a restricted filesystem root and a numeric user and group ID. The
kernel uses a cgroup to account for, limit and stop a set of processes together.

See [Guest networking](network/guest-networking.md) for what the guest can reach over its network.
See [Authorization](access/authorization.md) for who can ask impd to cross a boundary on their
behalf.

## Host container

On Linux, impd runs with the host data mount, read-only configuration and selected host devices for
virtualization, networking and optional storage and memory support. The container runs with a
private cgroup namespace, an explicit capability list and a syscall filter that allows the jailer to
change its root. impd needs mount and network administration to set up the VM, so treat the host
container as trusted infrastructure. Keep the host Docker socket and mounts that expose it out of
the container. Bootstrap and upgrade require the deployed image’s `no-docker` host contract.

Docker runs build instructions and pulls their dependencies inside a builder imp. impd refuses
public update calls for builder imps and chooses where to store the image it reads back as a stream.
Keep host paths out of the builder interface.

## Firecracker jail

impd reserves one numeric ID for both the jail user and group and records it on the imp. The ID is
unique in the host database. On jailed launches, impd uses that identity for Firecracker and its
virtual network interface, so Firecracker can run without effective capabilities. Firecracker’s
threads run under their own syscall filter. When impd builds a boot template in a jail, it uses a
reserved identity and a separate work area.

impd refuses allocation when the ID pool runs out. When you destroy an imp, keep its record until
jail cleanup succeeds, because the next imp can reuse the ID. impd tries to kill the processes in
the cgroup and uses the jail’s dedicated user ID to check for survivors. impd stops cleanup if a
process survives and refuses recursive deletion if a mount remains, because deletion could reach the
imp’s backing files.

impd rebuilds the jail root to avoid following paths the previous Firecracker process left there.
impd bind-mounts the imp’s data and snapshot directories at the paths Firecracker expects. Keep the
mounts private so changes to either mount tree stay on that side of the jail boundary. The bind
mounts disable access through device nodes and prevent setuid bits from taking effect. impd gives
Firecracker write access to the guest disk and any other files it needs to write. impd keeps control
of the directories that contain those files. Shared boot files and snapshot inputs mounted for
restore are read-only. Before starting or resuming a newly launched VM, impd takes back control of
the directory where Firecracker opens its sockets. Check which sockets and files impd can trust
after impd takes back the directory so Firecracker cannot add an entry during the check.

Firecracker writes the guest’s serial console to a log on the host. impd cuts a long log to its end
at each launch and on a timer, which limits the disk space that a guest can take by flooding its
console.

impd refuses to load a memory fork unless the launched VM has a jail and the network lease supplies
a namespace. Check the launched VM’s identity at load time, because the daemon setting can change
after launch. Firecracker opens the disk path stored in the snapshot, so impd puts a disk-sized
placeholder at the source disk’s path in the jail. impd switches the drive to the fork’s own disk
before resuming the VM. Keep that placeholder outside the bind mounts. impd refuses to create the
placeholder at a path that reaches the backing directory on the host.

## Host cgroups

For jailed launches, impd starts the jailer in the imp’s cgroup so teardown can kill the group. impd
refuses a jailed launch if it cannot set up that cgroup. When that blocks a wake, impd leaves the
imp asleep with its saved memory. `IMP_JAILER=false` permits unjailed starts, including on hosts
where cgroup setup is unavailable.

Delegate the CPU controller so impd can set up the cgroup. If you also delegate the memory
controller, impd sets a host memory limit above the guest’s RAM to leave room for Firecracker and
I/O. Before a sleep or a memory fork, impd lifts that limit, because the kernel can kill the VM when
a slow disk holds up the write of its memory file. The limit returns with the imp’s next VM. impd
disables swap for the group and enables group OOM kills. On a jailed launch, the page handler for
huge-page restores runs outside the chroot, under the jail identity and in the imp’s cgroup. The
handler reads the memory file through a descriptor impd opens read-only. Keep the cgroup in place
when lifting the CPU quota for snapshot work so impd can still kill its processes during cleanup.

## Workload container

The guest agent keeps its own root and starts the workload init, which runs as PID 1 in the
workload’s own mount, PID and cgroup namespaces. The workload runs on the user disk with its own
device entries and runtime mounts. It gets a read-only view of the system drive without the agent’s
runtime mounts, so deleting a device entry or unmounting the system drive inside the workload leaves
the agent’s copies in place. The workload init starts processes without passing them its control
socket so they cannot issue launch commands or forge exits through an inherited descriptor.

Docker inside the workload uses the guest kernel and the cgroups delegated to the workload. Anyone
with access to the Docker socket can control the Docker daemon in that imp. Keep ordinary exec,
workload file access and guest Unix socket paths rooted in the workload, including for root callers.
The agent needs a live workload init to start workload commands and an open workload root to access
files. Outer exec runs a root command in the guest agent’s environment. impd requires host-wide
`manage` authority and refuses exec tickets for this path. The agent requires a cgroup for each
outer exec under a shared memory limit.
