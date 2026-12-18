#!/usr/bin/env python3
"""Linux workstation side: turn a remote RFC 2217 port into a local virtual COM port.

No sudo needed. Creates a pty and a fixed-name symlink to it:

    python3 uart_client.py --unix ~/.orca-uart/sock/uart-1-ab12.sock   # SSH tunnel socket
    python3 uart_client.py 192.168.1.10 --link /tmp/ttyLAB           # plain TCP

The link is guarded by a lock file next to it, so a second client cannot take over a link
that is still in use, and stale links (pointing at a pty that is gone or belongs to someone
else) are removed.

Then open the link with any serial tool, e.g.  picocom -b 115200 ~/dev/ttyUART0
Baud rate changes made by the tool are forwarded to the PC's real port.
"""
import argparse
import fcntl
import glob
import os
import select
import signal
import socket
import sys
import termios
import threading
import time
import tty

import serial

# termios speed constant -> baud number
SPEEDS = {getattr(termios, n): int(n[1:]) for n in dir(termios)
          if n.startswith("B") and n[1:].isdigit()}


def lock_path(link):
    d, base = os.path.split(link)
    return os.path.join(d, "." + base + ".lock")


def ancestors():
    """This process and its parents (a wrapper such as `timeout` has the same command line)."""
    pids, pid = set(), os.getpid()
    while pid > 1 and pid not in pids:
        pids.add(pid)
        try:
            with open(f"/proc/{pid}/status") as f:
                pid = next(int(l.split()[1]) for l in f if l.startswith("PPid:"))
        except (OSError, StopIteration, ValueError):
            break
    return pids


def link_users(link):
    """Pids of this user's other uart_client processes using the same link (covers old clients without a lock)."""
    mine, uid, found = ancestors(), os.getuid(), []
    for d in glob.glob("/proc/[0-9]*"):
        try:
            if os.stat(d).st_uid != uid or int(d[6:]) in mine:
                continue
            with open(d + "/cmdline", "rb") as f:
                argv = f.read().decode(errors="replace").split("\0")
        except (OSError, ValueError):
            continue
        if not any(a.endswith("uart_client.py") for a in argv) or "--link" not in argv:
            continue
        i = argv.index("--link") + 1
        if i < len(argv) and os.path.abspath(os.path.expanduser(argv[i])) == link:
            found.append(int(d[6:]))
    return found


def stale(path):
    """True when a symlink points at a tty that no longer exists or is not ours (pty numbers are reused)."""
    try:
        target = os.readlink(path)
    except OSError:
        return False
    try:
        return os.stat(target).st_uid != os.getuid()
    except OSError:
        return True


def claim_link(link):
    """Lock the link for this process; returns the lock fd, or exits if another client holds it."""
    os.makedirs(os.path.dirname(link), exist_ok=True)
    fd = os.open(lock_path(link), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        owner = os.read(fd, 200).decode(errors="replace").strip()
        print(f"FAILED: {link} is in use by another uart_client ({owner or 'unknown'}). "
              "Stop that UART first (the same account on another PC?).", flush=True)
        sys.exit(3)
    others = link_users(link)
    if others:
        print(f"FAILED: {link} is in use by another uart_client (pid {', '.join(map(str, others))}). "
              "Stop that UART first.", flush=True)
        sys.exit(3)
    os.ftruncate(fd, 0)
    os.write(fd, f"pid {os.getpid()} since {time.strftime('%Y-%m-%d %H:%M:%S')}\n".encode())
    # Clean up stale links left by clients that were killed (SIGKILL, reboot, lost SSH session).
    for p in glob.glob(os.path.join(os.path.dirname(link), "ttyUART*")):
        if os.path.islink(p) and p != link and stale(p) and not link_users(p):
            try:
                os.unlink(p)
                print(f"removed stale link {p}", flush=True)
            except OSError:
                pass
    return fd


def make_pty(link):
    master, slave = os.openpty()
    tty.setraw(slave)
    name = os.ttyname(slave)
    if os.path.islink(link):
        os.unlink(link)
    os.symlink(name, link)
    return master, slave, name


class UnixSocket(socket.socket):
    """pyserial's RFC 2217 client sets TCP_NODELAY, which a Unix socket does not support."""
    def setsockopt(self, *args):
        try:
            super().setsockopt(*args)
        except OSError:
            pass


def use_unix_socket(path):
    def connect(_address, timeout=None, *_a, **_k):
        s = UnixSocket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(timeout)
        s.connect(path)
        return s
    socket.create_connection = connect


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("host", nargs="?", default="127.0.0.1", help="PC address running uart_server.py")
    p.add_argument("--unix", help="connect through this Unix socket (an SSH -R tunnel) instead of TCP")
    p.add_argument("--tcp-port", type=int, default=2217)
    p.add_argument("--baud", type=int, default=115200,
                   help="baud to use on connect (RFC 2217 always sends one; match the PC's)")
    p.add_argument("--link", default="~/dev/ttyUART0", help="virtual port path to create")
    args = p.parse_args()
    link = os.path.abspath(os.path.expanduser(args.link))
    lock = claim_link(link)  # before connecting, so a refused client never shows up on the PC

    where = f"{args.host}:{args.tcp_port}"
    if args.unix:
        args.unix = os.path.expanduser(args.unix)
        use_unix_socket(args.unix)
        where = args.unix
    remote = None
    for attempt in range(1, 4):
        try:
            remote = serial.serial_for_url(f"rfc2217://{args.host}:{args.tcp_port}", baudrate=args.baud, timeout=0.2)
            break
        except Exception as e:
            print(f"cannot reach the PC at {where} (try {attempt}/3): {e}", flush=True)
            time.sleep(1)
    if remote is None:
        print(f"FAILED: this machine cannot connect to {where}. " + (
            "Is the SSH tunnel still running?" if args.unix else
            "Is the UART shared on the PC, and does the PC's firewall allow that TCP port?"), flush=True)
        return 2
    # Keep the slave fd open ourselves so the pty survives the tool closing/reopening it.
    master, slave, name = make_pty(link)
    print(f"connected to {where}")
    print(f"virtual port: {link} -> {name}   (Ctrl+C to stop)", flush=True)

    alive = True
    def stop(*_):
        raise KeyboardInterrupt
    for sig in (signal.SIGTERM, signal.SIGHUP):  # killed, or its terminal closed
        signal.signal(sig, stop)

    def remote_to_pty():
        nonlocal alive
        while alive:
            try:
                data = remote.read(remote.in_waiting or 1)
                if data:
                    os.write(master, data)
            except Exception as e:
                print(f"remote error: {e}", flush=True)
                alive = False

    threading.Thread(target=remote_to_pty, daemon=True).start()

    last_baud = None
    last_check = 0.0
    try:
        while alive:
            r, _, _ = select.select([master], [], [], 0.2)
            if r:
                data = os.read(master, 1024)
                if data:
                    remote.write(data)
            # follow baud changes made by the app on the virtual port
            now = time.monotonic()
            if now - last_check > 0.5:
                last_check = now
                baud = SPEEDS.get(termios.tcgetattr(slave)[5])
                if baud and baud != last_baud:
                    if last_baud is not None:
                        print(f"baud -> {baud}", flush=True)
                        try:
                            remote.baudrate = baud
                        except serial.SerialException as e:
                            # e.g. the PC is stuck writing to a port nobody reads; keep the link up
                            print(f"baud change not confirmed by the PC: {e}", flush=True)
                    last_baud = baud
    except KeyboardInterrupt:
        pass
    finally:
        alive = False
        remote.close()
        try:
            if os.readlink(link) == name:  # never remove a link that now belongs to another client
                os.unlink(link)
        except OSError:
            pass
        os.close(lock)


if __name__ == "__main__":
    sys.exit(main())
