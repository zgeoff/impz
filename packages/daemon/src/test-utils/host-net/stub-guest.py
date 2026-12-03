"""A stand-in for a guest in the host lane: sends one UDP frame out of a tap, and captures the
UDP frames that arrive on an interface."""
import fcntl, os, socket, struct, sys, time, json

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


def inject(tap, dst_mac, src_mac, src, dst, dport):
    fd = os.open("/dev/net/tun", os.O_RDWR)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", tap.encode(), IFF_TAP | IFF_NO_PI))
    os.write(fd, build_frame(dst_mac, src_mac, src, dst, dport))
    time.sleep(0.2)


def capture(interface, seconds):
    sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3))
    sock.bind((interface, 0))
    sock.settimeout(0.2)
    seen = []
    end = time.time() + seconds
    while time.time() < end:
        try:
            frame = sock.recv(2048)
        except socket.timeout:
            continue
        if frame[12:14] != b"\x08\x00" or frame[23] != 17:
            continue
        seen.append({
            "source": socket.inet_ntoa(frame[26:30]),
            "destination": socket.inet_ntoa(frame[30:34]),
            "port": struct.unpack("!H", frame[36:38])[0],
        })
    print(json.dumps(seen))


if sys.argv[1] == "inject":
    inject(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6], int(sys.argv[7]))
else:
    capture(sys.argv[2], float(sys.argv[3]))
