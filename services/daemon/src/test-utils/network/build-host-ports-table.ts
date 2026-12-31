import { buildRuleset } from '../../services/network-policy/build-ruleset';
import { buildMockFirewallSlot } from './build-mock-firewall-slot';

interface HostPortsTableOptions {
  readonly hostTcpPorts: readonly number[];

  // the interface of the one open slot
  readonly tap: string;
}

// impd's nft table for one open imp, which carries the input chain that decides what a guest
// reaches in the host container.
export function buildHostPortsTable(options: HostPortsTableOptions): string {
  return buildRuleset({
    slots: [buildMockFirewallSlot({ slot: 0, tap: options.tap, mode: 'open' })],
    networks: [],
    subnet: '10.66.0.0/16',
    dnsServers: [],
    privateRanges: [],
    blocked6: [],
    public4: [],
    public6: [],
    uplinks4: [],
    uplinks6: [],
    dnsPort: 7053,
    hostTcpPorts: options.hostTcpPorts,
    setSize: 4096,
  });
}
