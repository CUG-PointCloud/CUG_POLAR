#!/usr/bin/python3
"""Announce an opaque device tag on the CUG link. No listener, secrets or commands."""
import base64
import fcntl
import hashlib
import ipaddress
from pathlib import Path
import socket
import struct
import subprocess
import time

NET = ipaddress.ip_network("172.27.0.0/16")
GROUP = ("239.255.73.19", 32769)
INTERFACE = "wlan0"
KEY = Path("/etc/ssh/ssh_host_ed25519_key.pub")


def announce():
    tag = b"G2\x02" + hashlib.sha256(base64.b64decode(KEY.read_bytes().split()[1])).digest()[:16]
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as ctl:
        while True:
            try:
                req = struct.pack("256s", INTERFACE.encode())
                addr = fcntl.ioctl(ctl, 0x8915, req)[20:24]  # SIOCGIFADDR
                if ipaddress.ip_address(addr) in NET:
                    ssid = subprocess.run(["/usr/sbin/iwgetid", INTERFACE, "-r"],
                                          capture_output=True, timeout=2)
                    if ssid.returncode == 0 and ssid.stdout.strip() == b"CUG":
                        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                            s.bind((socket.inet_ntoa(addr), 0))
                            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, addr)
                            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
                            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 0)
                            s.sendto(tag, GROUP)
            except (OSError, subprocess.TimeoutExpired):
                # wlan0 can appear late, roam or reacquire a different DHCP address.
                pass
            time.sleep(2)


if __name__ == "__main__":
    announce()
