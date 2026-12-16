import { expect, test } from 'bun:test';
import { buildUnshare } from '../../test-utils/host-net/build-unshare';
import { probeUnshare } from '../../test-utils/host-net/probe-unshare';

// the scenario builds a slot's namespace through the adapter inside an unshared network namespace
// and sends frames from a stand-in guest
test.skipIf(!probeUnshare(['nft', 'list', 'ruleset']))(
  '#setupSlot builds a namespace that translates, checks sources and guards the gateway, and #releaseSlot removes it',
  async () => {
    const unshare = buildUnshare({ mount: true, uid: process.getuid?.() });

    const scenario = new URL('../../test-utils/host-net/run-netns-scenario.ts', import.meta.url);

    const child = Bun.spawn(
      [
        ...unshare,
        'bash',
        '-euo',
        'pipefail',
        '-c',
        `mount -t tmpfs tmpfs /run && mkdir -p /run/netns && ip link set lo up && exec "${process.execPath}" "${scenario.pathname}"`,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    );

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    const seen: unknown = JSON.parse(stdout);

    expect({ exitCode, stderr, seen }).toStrictEqual({
      exitCode: 0,
      stderr: '',
      seen: {
        attachment: { kind: 'netns', netns: 'imp-lane-1', tap: 'tap0', hostIf: 'imp1' },
        route: '10.66.0.6 via 169.254.0.2 dev imp1 onlink',
        fromLinkAddress: [
          { source: '10.66.0.6', destination: '203.0.113.9', protocol: 'udp', port: 5353 },
        ],
        spoofed: [],
        spoofedAsOutside: [],

        // the SYN leaves for the host end under the outside address, and the broker answers it
        // with a SYN and ACK
        toBrokerPort: {
          seen: [{ source: '10.66.0.6', destination: '169.254.0.1', protocol: 'tcp', port: 7000 }],
          answer: { flags: 18 },
        },
        toResolverPort: {
          seen: [{ source: '10.66.0.6', destination: '169.254.0.1', protocol: 'tcp', port: 7053 }],
          answer: { flags: 18 },
        },
        toOtherGatewayPort: { seen: [], answer: { flags: null } },
        after: { namespaces: '', links: ['lo'], routes: '' },
      },
    });
  },
);
