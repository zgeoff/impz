import type { GuestArch } from '@impz/api';
import type { FirecrackerClient, HugePages } from './firecracker-client';

export function createMarks() {
  const marks: Record<string, number> = {};
  let last = performance.now();

  const setMark = (step: string): void => {
    const now = performance.now();

    marks[step] = Math.round(now - last);
    last = now;
  };

  // takes the marks that another timer made, as the last mark of this one
  const addMarks = (added: Readonly<Record<string, number>>): void => {
    Object.assign(marks, added);

    last = performance.now();
  };

  return { marks, setMark, addMarks };
}

interface VmConfig {
  readonly kernelPath: string;
  readonly bootArgs: string;
  readonly vcpus: number;
  readonly memoryMib: number;
  readonly hugePages: HugePages;
  readonly diskPath: string;
  readonly systemDrivePath: string;
  readonly vsockPath: string;
  readonly tap: string;
  readonly guestMac: string;
}

// quiet drops the console to level 4, so loglevel=5 after it puts warnings back
const X86_64_BOOT_ARGS = [
  'console=ttyS0 quiet loglevel=5 reboot=k panic=1 pci=off',
  'i8042.noaux i8042.nomux i8042.nopnp i8042.dumbkbd',
  'root=/dev/vdb rootfstype=squashfs ro init=/imp-agent',
] as const;

// an arm64 guest has no PS/2 controller, and its virtio devices may sit on a PCI bus
const ARM64_BOOT_ARGS = [
  'console=ttyS0 quiet loglevel=5 reboot=k panic=1',
  'root=/dev/vdb rootfstype=squashfs ro init=/imp-agent',
] as const;

export function pickBaseBootArgs(arch: GuestArch): readonly string[] {
  return arch === 'arm64' ? ARM64_BOOT_ARGS : X86_64_BOOT_ARGS;
}

export const VM_DEVICES = {
  drives: { rootfs: 'rootfs', system: 'system' },
  vsockCid: 3,
  iface: 'eth0',
  balloon: {
    amountMib: 0,
    deflateOnOom: true,
    statsPollingIntervalS: 1,
    freePageReporting: true,
  },
} as const;

// a template restore takes the snapshot's devices, so a cold boot and a
// template build must configure the same ones
export async function setupVm(
  api: Readonly<FirecrackerClient>,
  config: Readonly<VmConfig>,
): Promise<void> {
  await api.putBootSource({ kernelImagePath: config.kernelPath, bootArgs: config.bootArgs });

  await api.putMachineConfig({
    vcpuCount: config.vcpus,
    memSizeMib: config.memoryMib,
    hugePages: config.hugePages,
  });

  // drives enumerate in PUT order: rootfs is vda, the system drive vdb;
  // neither is a Firecracker root device, which would add root=/dev/vda
  await api.putDrive({
    driveId: VM_DEVICES.drives.rootfs,
    pathOnHost: config.diskPath,
    isRootDevice: false,
    isReadOnly: false,
  });

  await api.putDrive({
    driveId: VM_DEVICES.drives.system,
    pathOnHost: config.systemDrivePath,
    isRootDevice: false,
    isReadOnly: true,
  });

  await api.putVsock({ guestCid: VM_DEVICES.vsockCid, udsPath: config.vsockPath });

  await api.putNetworkInterface({
    ifaceId: VM_DEVICES.iface,
    hostDevName: config.tap,
    guestMac: config.guestMac,
  });

  await api.putBalloon(VM_DEVICES.balloon);
}
