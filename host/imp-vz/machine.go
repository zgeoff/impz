//go:build darwin

package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"time"

	"github.com/Code-Hex/vz/v3"
)

// machineSpec is the body of PUT /machine, and the device set that a vz
// memory artifact's config part holds: a restore must use the same one.
type machineSpec struct {
	Vcpus             uint    `json:"vcpus"`
	MemoryMib         uint64  `json:"memoryMib"`
	Kernel            string  `json:"kernel"`
	Cmdline           string  `json:"cmdline"`
	Disks             []disk  `json:"disks"` // the user disk first, the system drive second
	Mac               string  `json:"mac"`
	MachineIdentifier []byte  `json:"machineIdentifier,omitempty"` // generated when empty
	BalloonTargetMib  *uint64 `json:"balloonTargetMib,omitempty"`
}

type disk struct {
	Path     string `json:"path"`
	ReadOnly bool   `json:"readOnly"`
}

// buildConfig turns a spec into a validated configuration. The device set is
// fixed: the disks in order, one file-handle NIC, vsock, a balloon, a virtio
// console and an entropy device. Nothing in it breaks a save, such as a USB
// pointer.
func buildConfig(spec *machineSpec, console *os.File, nic *os.File) (*vz.VirtualMachineConfiguration, error) {
	boot, err := vz.NewLinuxBootLoader(spec.Kernel, vz.WithCommandLine(spec.Cmdline))
	if err != nil {
		return nil, fmt.Errorf("boot loader: %w", err)
	}
	config, err := vz.NewVirtualMachineConfiguration(boot, spec.Vcpus, spec.MemoryMib<<20)
	if err != nil {
		return nil, fmt.Errorf("configuration: %w", err)
	}

	var id *vz.GenericMachineIdentifier
	if len(spec.MachineIdentifier) == 0 {
		id, err = vz.NewGenericMachineIdentifier()
	} else {
		id, err = vz.NewGenericMachineIdentifierWithData(spec.MachineIdentifier)
	}
	if err != nil {
		return nil, fmt.Errorf("machine identifier: %w", err)
	}
	spec.MachineIdentifier = id.DataRepresentation()
	platform, err := vz.NewGenericPlatformConfiguration(vz.WithGenericMachineIdentifier(id))
	if err != nil {
		return nil, fmt.Errorf("platform: %w", err)
	}
	config.SetPlatformVirtualMachineConfiguration(platform)

	var storage []vz.StorageDeviceConfiguration
	for _, d := range spec.Disks {
		// Full synchronization makes a guest fsfreeze reach the file before a
		// clone.
		a, err := vz.NewDiskImageStorageDeviceAttachmentWithCacheAndSync(d.Path, d.ReadOnly,
			vz.DiskImageCachingModeAutomatic, vz.DiskImageSynchronizationModeFull)
		if err != nil {
			return nil, fmt.Errorf("disk %s: %w", d.Path, err)
		}
		blk, err := vz.NewVirtioBlockDeviceConfiguration(a)
		if err != nil {
			return nil, fmt.Errorf("block device: %w", err)
		}
		storage = append(storage, blk)
	}
	config.SetStorageDevicesVirtualMachineConfiguration(storage)

	netDev, err := buildNetworkDevice(nic, spec.Mac)
	if err != nil {
		return nil, err
	}
	config.SetNetworkDevicesVirtualMachineConfiguration([]*vz.VirtioNetworkDeviceConfiguration{netDev})

	sock, err := vz.NewVirtioSocketDeviceConfiguration()
	if err != nil {
		return nil, fmt.Errorf("vsock: %w", err)
	}
	config.SetSocketDevicesVirtualMachineConfiguration([]vz.SocketDeviceConfiguration{sock})

	balloon, err := vz.NewVirtioTraditionalMemoryBalloonDeviceConfiguration()
	if err != nil {
		return nil, fmt.Errorf("balloon: %w", err)
	}
	config.SetMemoryBalloonDevicesVirtualMachineConfiguration([]vz.MemoryBalloonDeviceConfiguration{balloon})

	devNull, err := os.Open(os.DevNull)
	if err != nil {
		return nil, err
	}
	serial, err := vz.NewFileHandleSerialPortAttachment(devNull, console)
	if err != nil {
		return nil, fmt.Errorf("console attachment: %w", err)
	}
	consoleDev, err := vz.NewVirtioConsoleDeviceSerialPortConfiguration(serial)
	if err != nil {
		return nil, fmt.Errorf("console: %w", err)
	}
	config.SetSerialPortsVirtualMachineConfiguration([]*vz.VirtioConsoleDeviceSerialPortConfiguration{consoleDev})

	entropy, err := vz.NewVirtioEntropyDeviceConfiguration()
	if err != nil {
		return nil, fmt.Errorf("entropy: %w", err)
	}
	config.SetEntropyDevicesVirtualMachineConfiguration([]*vz.VirtioEntropyDeviceConfiguration{entropy})

	if ok, err := config.Validate(); !ok || err != nil {
		return nil, fmt.Errorf("validate: %w", err)
	}
	if ok, err := config.ValidateSaveRestoreSupport(); !ok || err != nil {
		return nil, fmt.Errorf("save and restore support: %w", err)
	}
	return config, nil
}

func buildNetworkDevice(nic *os.File, mac string) (*vz.VirtioNetworkDeviceConfiguration, error) {
	attachment, err := vz.NewFileHandleNetworkDeviceAttachment(nic)
	if err != nil {
		return nil, fmt.Errorf("network attachment: %w", err)
	}
	dev, err := vz.NewVirtioNetworkDeviceConfiguration(attachment)
	if err != nil {
		return nil, fmt.Errorf("network device: %w", err)
	}
	hw, err := net.ParseMAC(mac)
	if err != nil {
		return nil, fmt.Errorf("mac %q: %w", mac, err)
	}
	m, err := vz.NewMACAddress(hw)
	if err != nil {
		return nil, fmt.Errorf("mac: %w", err)
	}
	dev.SetMACAddress(m)
	return dev, nil
}

// waitForState waits until the VM reaches one of the states.
func waitForState(vm *vz.VirtualMachine, timeout time.Duration, want ...vz.VirtualMachineState) error {
	deadline := time.After(timeout)
	for {
		s := vm.State()
		for _, w := range want {
			if s == w {
				return nil
			}
		}
		if s == vz.VirtualMachineStateError {
			return errors.New("the VM is in the error state")
		}
		select {
		case <-vm.StateChangedNotify():
		case <-time.After(50 * time.Millisecond):
		case <-deadline:
			return fmt.Errorf("the VM is %s after %s", s, timeout)
		}
	}
}
