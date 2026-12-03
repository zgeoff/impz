"""A stand-in for a guest in the host lane: sends one UDP frame out of a tap, opens one TCP
connection from a tap and reports the answer to its SYN, and captures the IPv4 frames that arrive
on an interface."""
import fcntl, os, select, socket, struct, sys, time, json

TUNSETIFF = 0x400454CA
IFF_TAP = 0x0002
IFF_NO_PI = 0x1000


def checksum(data):
    if len(data) % 2:
        data += b"\0"
    total = sum(struct.unpack("!%dH" % (len(data) // 2), data))
    while total >> 16:
        total = (total & 0xFFFF) + (total >> 16)
    return ~total & 0xFFFF


def mac(text):
    return bytes(int(part, 16) for part in text.split(":"))


def build_frame(dst_mac, src_mac, src, dst, dport):
    payload = b"imp-lane"
    udp = struct.pack("!HHHH", 40000, dport, 8 + len(payload), 0) + payload
    header = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(udp), 1, 0, 64, 17, 0,
                         socket.inet_aton(src), socket.inet_aton(dst))
    header = header[:10] + struct.pack("!H", checksum(header)) + header[12:]
    return mac(dst_mac) + mac(src_mac) + b"\x08\x00" + header + udp


def source_port(dport):
    # one per destination, so a retransmitted answer of an earlier connection is not this one's
    return 40000 + dport % 1000


def build_syn(dst_mac, src_mac, src, dst, dport):
    source = socket.inet_aton(src)
    target = socket.inet_aton(dst)
    tcp = struct.pack("!HHIIBBHHH", source_port(dport), dport, 1000, 0, 5 << 4, 0x02, 8192, 0, 0)
    pseudo = source + target + struct.pack("!BBH", 0, 6, len(tcp))
    tcp = tcp[:16] + struct.pack("!H", checksum(pseudo + tcp)) + tcp[18:]
    header = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(tcp), 2, 0, 64, 6, 0, source, target)
    header = header[:10] + struct.pack("!H", checksum(header)) + header[12:]
    return mac(dst_mac) + mac(src_mac) + b"\x08\x00" + header + tcp


def open_tap(tap):
    fd = os.open("/dev/net/tun", os.O_RDWR)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", tap.encode(), IFF_TAP | IFF_NO_PI))
    return fd


def connect(tap, dst_mac, src_mac, src, dst, dport):
    fd = open_tap(tap)
    os.write(fd, build_syn(dst_mac, src_mac, src, dst, dport))
    end = time.time() + 2
    flags = None
    while flags is None and time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.2)
        if not ready:
            continue
        frame = os.read(fd, 2048)
        # a TCP segment from the address the guest dialed, to the source port of this connection
        if frame[12:14] == b"\x08\x00" and frame[23] == 6 and socket.inet_ntoa(frame[26:30]) == dst \
                and struct.unpack("!H", frame[36:38])[0] == source_port(dport):
            flags = frame[47]
    print(json.dumps({"flags": flags}))


def inject(tap, dst_mac, src_mac, src, dst, dport):
    fd = open_tap(tap)
    os.write(fd, build_frame(dst_mac, src_mac, src, dst, dport))
    time.sleep(0.2)


def capture(interface):
    sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
    sock.bind((interface, 0))
    seen = []
    print("ready", flush=True)
    # captures until the caller writes a line to stdin, so no timer decides what it saw
    while True:
        ready, _, _ = select.select([sock, sys.stdin], [], [])
        if sys.stdin in ready:
            sys.stdin.readline()
            break
        frame = sock.recv(2048)
        if frame[12:14] != b"\x08\x00" or frame[23] not in (6, 17):
            continue
        seen.append({
            "source": socket.inet_ntoa(frame[26:30]),
            "destination": socket.inet_ntoa(frame[30:34]),
            "protocol": "tcp" if frame[23] == 6 else "udp",
            "port": struct.unpack("!H", frame[36:38])[0],
        })
    print(json.dumps(seen))


if sys.argv[1] == "inject":
    inject(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], int(sys.argv[7]))
elif sys.argv[1] == "connect":
    connect(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], int(sys.argv[7]))
else:
    capture(sys.argv[2])
