#!/usr/bin/env python3
"""PC side: share a physical COM port over the network using RFC 2217.

Workstations connect with uart_client.py (or any RFC 2217 client).

By default the traffic is printed as a log (TX->dev / RX<-dev lines).
With --console this terminal is also a serial terminal: the device's output
shows as it is, and what you type goes to the device, while a workstation
can be connected at the same time (both see the device's output).
Ctrl+] quits the console.

    python uart_server.py COM3 --baud 115200 --console    # Windows
    python uart_server.py /dev/ttyUSB0 --baud 115200       # Linux
"""
import argparse
import codecs
import glob
import json
import datetime
import os
import socket
import sys
import threading
import time

import serial
import serial.rfc2217


LOG = None
CONSOLE = False
CLOG = None  # the console log (what the device printed, as text), if asked for


class ConsoleLog:
    """A readable session log: the device's output as plain text (no color codes),
    each line stamped with its time, plus the commands workstations sent."""

    ANSI = None

    def __init__(self, path):
        import re
        ConsoleLog.ANSI = re.compile(r"\x1b(\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07|[@-Z\\-_])")
        self.f = open(path, "a", encoding="utf-8", newline="\n")
        self.path = path
        self.line = ""
        self.lock = threading.Lock()
        self.last_flush = time.monotonic()

    def stamp(self):
        return datetime.datetime.now().strftime("[%Y-%m-%d %H:%M:%S.%f")[:-3] + "] "

    def device(self, text):
        # An escape sequence can be split across reads: keep an unfinished one for next time.
        text = getattr(self, "pend", "") + text
        self.pend = ""
        k = text.rfind("")
        if k >= 0 and not ConsoleLog.ANSI.match(text, k):
            text, self.pend = text[:k], text[k:]
            if len(self.pend) > 32:  # not an escape sequence after all
                text, self.pend = text + self.pend, ""
        text = ConsoleLog.ANSI.sub("", text)
        with self.lock:
            for ch in text:
                if ch == "\n":
                    self.f.write(self.stamp() + self.line + "\n")
                    self.line = ""
                elif ch == "\r":
                    continue
                elif ch in ("\x08", "\x7f"):
                    self.line = self.line[:-1]
                elif ch == "\t" or ch.isprintable():
                    self.line += ch
            self.maybe_flush()

    def note(self, who, text):
        with self.lock:
            if self.line:
                self.f.write(self.stamp() + self.line + "\n")
                self.line = ""
            self.f.write(f"{self.stamp()}>>> [{who}] {text}\n")
            self.maybe_flush()

    def maybe_flush(self):
        now = time.monotonic()
        if now - self.last_flush > 0.5:
            self.f.flush()
            self.last_flush = now

    def close(self):
        with self.lock:
            if self.line:
                self.f.write(self.stamp() + self.line + "\n")
            self.f.close()
OUT_LOCK = threading.Lock()


def stamp():
    return datetime.datetime.now().strftime("%H:%M:%S.%f")[:-3]


def log_only(line):
    if LOG:
        LOG.write(line + "\n")
        LOG.flush()


def emit(line):
    """A status line: printed (dimmed on its own line in console mode) and logged."""
    log_only(line)
    with OUT_LOCK:
        if CONSOLE:
            sys.stdout.write(f"\r\n\x1b[2m[uart] {line}\x1b[0m\r\n")
        else:
            sys.stdout.write(line + "\n")
        sys.stdout.flush()


def fmt(direction, data, hex_mode):
    if hex_mode:
        body = data.hex(" ")
    else:
        text = data.decode("utf-8", "backslashreplace")
        body = "".join(c if c.isprintable() else repr(c)[1:-1] for c in text)
    return f"{stamp()} {direction} [{len(data):4d}] {body}"


def show(direction, data, hex_mode):
    line = fmt(direction, data, hex_mode)
    log_only(line)
    if not CONSOLE:
        with OUT_LOCK:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()


def tolerate_missing_modem_lines(ser):
    """Some ports (USB adapters without flow pins, ptys) fail modem-line ioctls.
    Make those reads return False and writes no-ops instead of killing the link."""
    try:
        ser.cts
        return False
    except Exception:
        base = type(ser)

        class NoModemLines(base):
            cts = dsr = ri = cd = property(lambda self: False)

            def _update_dtr_state(self):
                pass

            def _update_rts_state(self):
                pass

        ser.__class__ = NoModemLines
        return True


class Hub:
    """The serial port, shared by the local console and any number of workstations."""

    def __init__(self, ser, hex_mode):
        self.ser = ser
        self.hex_mode = hex_mode
        self.write_lock = threading.Lock()
        self.clients = set()
        self.last_input = 0.0
        self.clients_lock = threading.Lock()
        self.alive = True
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.log_decoder = codecs.getincrementaldecoder("utf-8")("replace")
        # Console mode: what workstations typed, so the device's echo of it can be hidden
        # here (their colored line already shows it). "EOL" stands for an Enter.
        self.expect = []
        self.expect_until = 0.0
        self.expect_lock = threading.Lock()

    def expect_echo(self, data):
        toks = []
        for ch in data.decode("utf-8", "replace"):
            if ch == "\r" or ch == "\n":
                if not toks or toks[-1] != "EOL":
                    toks.append("EOL")
            elif ch.isprintable():
                toks.append(ch)
        with self.expect_lock:
            if not self.expect or time.monotonic() > self.expect_until:
                self.expect = []  # nothing pending, or a stale leftover
                self.echo_started = False
            self.expect.extend(toks)
            self.expect_until = time.monotonic() + 1.5

    def hide_echo(self, text):
        """Drops the device's echo of workstation commands, including the line editor's
        redraw tricks (" \r" wraps, escape sequences); everything else passes through."""
        with self.expect_lock:
            if not self.expect:
                return text
            if time.monotonic() > self.expect_until:
                self.expect = []
                return text
            i, n = 0, len(text)
            head = ""
            if not getattr(self, "echo_started", False) and self.expect[0] != "EOL":
                # The echo may come after other output (a fresh prompt, a log line):
                # pass that through and start where the typed text shows up.
                want = "".join(t for t in self.expect[:8] if t != "EOL")
                k = 0
                while k < n:
                    if want and text[k] == want[0]:
                        m = min(len(want), n - k)
                        if text[k:k + m] == want[:m] and (m >= min(4, len(want)) or k + m == n):
                            break
                    k += 1
                head, i = text[:k], k
                if k == n:
                    return text
                self.echo_started = True
            while i < n and self.expect:
                c, tok = text[i], self.expect[0]
                if tok == "EOL" and c in "\r\n":
                    if c == "\n":
                        self.expect.pop(0)
                    i += 1
                    continue
                if c == tok:
                    self.expect.pop(0)
                    i += 1
                    self.expect_until = time.monotonic() + 1.5
                    continue
                if c == "\x1b":  # an escape sequence from the line editor
                    j = i + 1
                    if j < n and text[j] == "[":
                        j += 1
                        while j < n and not text[j].isalpha():
                            j += 1
                    i = j + 1
                    continue
                if c in " \r\x08\x07":
                    i += 1
                    continue
                if "EOL" in self.expect:
                    # The line editor redrew the line its own way (mksh/busybox scroll a long
                    # line with "<" ">" markers, CRs and spaces): skip to the end of that line.
                    j = text.find("\n", i)
                    self.expect_until = time.monotonic() + 1.5
                    if j < 0:
                        i = n  # the rest of this read is still the echo
                        break
                    del self.expect[: self.expect.index("EOL") + 1]
                    i = j + 1
                    self.echo_started = False  # a further pasted line is looked for afresh
                    if self.expect and self.expect[0] != "EOL":
                        break  # hand the rest back as output; the next read finds that echo
                    continue
                self.expect = []  # not an echo after all
                break
            return head + text[i:]

    def write(self, data, direction):
        show(direction, data, self.hex_mode)
        if "resize" not in direction:
            self.last_input = time.monotonic()
        with self.write_lock:
            self.ser.write(data)

    def send_size(self, cols, rows):
        """Tell the device's shell how big the PC terminal is, so long lines wrap instead of
        being redrawn. Ctrl+U first clears anything half-typed so the command runs alone;
        its echo is hidden like a workstation command's."""
        cmd = f"stty cols {cols} rows {rows} 2>/dev/null\r".encode()
        if CONSOLE and not self.hex_mode:
            self.expect_echo(cmd)
        self.write(b"\x15" + cmd, "TX->dev (resize)")

    def serial_reader(self):
        while self.alive:
            try:
                data = self.ser.read(self.ser.in_waiting or 1)
            except Exception as e:
                emit(f"!! serial error: {e}")
                self.alive = False
                os._exit(4)
            if not data:
                continue
            show("RX<-dev", data, self.hex_mode)
            if CLOG and not (CONSOLE and not self.hex_mode):
                CLOG.device(self.log_decoder.decode(data))
            if CONSOLE:
                with OUT_LOCK:
                    if self.hex_mode:
                        sys.stdout.write(data.hex(" ") + " ")
                    else:
                        text = self.hide_echo(self.decoder.decode(data))
                        if CLOG:
                            CLOG.device(text)
                        # The device's `clear` sends only "erase screen" (ESC[2J); also drop
                        # the scrollback here (ESC[3J) so the PC view is really clean.
                        sys.stdout.write(text.replace("\x1b[2J", "\x1b[2J\x1b[3J"))
                    sys.stdout.flush()
            with self.clients_lock:
                clients = list(self.clients)
            for c in clients:  # every workstation sees the device's output
                c.send(data)


# Background colors for the workstation tags in console mode (fg;bg).
TAG_COLORS = ["30;46", "30;43", "30;45", "30;42", "97;44", "97;41"]


def visible(data):
    """Bytes a workstation typed, as one readable line: control keys spelled out."""
    out = []
    for ch in data.decode("utf-8", "replace"):
        if ch in "\r\n":
            continue
        if ch == "\x1b":
            out.append("<ESC>")
        elif ch in ("\x7f", "\x08"):
            out.append("<BS>")
        elif ord(ch) < 32:
            out.append("^" + chr(ord(ch) + 64))
        else:
            out.append(ch)
    return "".join(out)


class Client:
    """One workstation connected over RFC 2217."""

    def __init__(self, hub, sock, addr):
        self.hub = hub
        self.sock = sock
        self.addr = addr
        self.alive = True
        self.rfc2217 = serial.rfc2217.PortManager(hub.ser, self)
        color = TAG_COLORS[sum(map(ord, addr)) % len(TAG_COLORS)]
        self.color = color
        self.tag = f"\x1b[{color};1m {addr} \x1b[0m"
        self.pending = b""
        self.last = 0.0
        self.pending_lock = threading.Lock()
        if CONSOLE:
            threading.Thread(target=self.flush_idle, daemon=True).start()

    # Console mode: show what this workstation sends, a line at a time, under its colored tag.
    def note(self, data):
        if not CONSOLE:
            return
        with self.pending_lock:
            self.pending += data
            self.last = time.monotonic()
            while True:
                cuts = [i for i in (self.pending.find(b"\r"), self.pending.find(b"\n")) if i >= 0]
                if not cuts:
                    break
                cut = min(cuts)
                line, self.pending = self.pending[:cut + 1], self.pending[cut + 1:].lstrip(b"\r\n")
                self.show_line(line, ended=True)

    def flush_idle(self):
        while self.alive:
            time.sleep(0.3)
            with self.pending_lock:
                if self.pending and time.monotonic() - self.last > 0.8:
                    line, self.pending = self.pending, b""
                    self.show_line(line, ended=False)

    def show_line(self, line, ended):
        text = visible(line)
        if not text and not ended:
            return
        if CLOG:
            CLOG.note(self.addr, text + (" [Enter]" if ended else ""))
        mark = " [Enter]" if ended else ""
        with OUT_LOCK:
            # The whole line on the workstation's color (\x1b[K paints to the right edge).
            sys.stdout.write(f"\r\n{self.tag}\x1b[{self.color}m | {text}{mark} \x1b[K\x1b[0m\r\n")
            sys.stdout.flush()

    # PortManager calls this to send telnet replies to the client
    def write(self, data):
        self.sock.sendall(data)

    def send(self, data):
        try:
            self.sock.sendall(b"".join(self.rfc2217.escape(data)))
        except OSError:
            self.alive = False

    def run(self):
        while self.alive:
            try:
                data = self.sock.recv(1024)
                if not data:
                    break
                baud = self.hub.ser.baudrate
                payload = b"".join(self.rfc2217.filter(data))
                if self.hub.ser.baudrate != baud:
                    emit(f".. workstation set baud {baud} -> {self.hub.ser.baudrate}")
                if payload:
                    if CONSOLE and not self.hub.hex_mode:
                        self.hub.expect_echo(payload)  # before the device can answer
                    self.hub.write(payload, f"TX->dev ({self.addr})")
                    self.note(payload)
            except (ConnectionResetError, ConnectionAbortedError):
                break  # the workstation went away
            except Exception as e:
                emit(f"!! net error: {e}")
                break
        self.alive = False


# ---- local keyboard (console mode) ----
QUIT = "\x1d"  # Ctrl+]
WIN_KEYS = {"H": "\x1b[A", "P": "\x1b[B", "M": "\x1b[C", "K": "\x1b[D", "G": "\x1b[H", "O": "\x1b[F",
            "S": "\x1b[3~", "R": "\x1b[2~", "I": "\x1b[5~", "Q": "\x1b[6~"}


def keyboard_windows(hub, backspace="bs"):
    import ctypes
    import msvcrt
    k32 = ctypes.windll.kernel32
    h_in = k32.GetStdHandle(-10)
    mode = ctypes.c_uint()
    if k32.GetConsoleMode(h_in, ctypes.byref(mode)):
        k32.SetConsoleMode(h_in, mode.value & ~0x0001)  # Ctrl+C becomes a key for the device
    h_out = k32.GetStdHandle(-11)
    if k32.GetConsoleMode(h_out, ctypes.byref(mode)):
        k32.SetConsoleMode(h_out, mode.value | 0x0004)  # ANSI colors/cursor from the device
    while hub.alive:
        out = []
        ch = msvcrt.getwch()
        while True:
            if ch == QUIT:
                return
            if ch in ("\x00", "\xe0"):
                out.append(WIN_KEYS.get(msvcrt.getwch(), ""))
            elif ch == "\x08" and backspace == "del":
                out.append("\x7f")
            else:
                out.append(ch)
            if not msvcrt.kbhit():  # send a paste in one write
                break
            ch = msvcrt.getwch()
        data = "".join(out).encode("utf-8")
        if data:
            hub.write(data, "TX->dev (local)")


def keyboard_posix(hub):
    import termios
    import tty
    fd = sys.stdin.fileno()
    old = termios.tcgetattr(fd)
    tty.setraw(fd)
    try:
        while hub.alive:
            data = os.read(fd, 1024)
            if not data or QUIT.encode() in data:
                return
            hub.write(data, "TX->dev (local)")
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("port", help="serial port, e.g. COM3 or /dev/ttyUSB0")
    p.add_argument("--baud", type=int, default=115200)
    p.add_argument("--listen", default="127.0.0.1",
                   help="address to listen on (workstations come in through SSH tunnels; 0.0.0.0 opens it to the LAN)")
    p.add_argument("--tcp-port", type=int, default=0,
                   help="TCP port to listen on; 0 (default) picks a free one, written to --ready-file")
    p.add_argument("--hex", action="store_true", help="show traffic as hex")
    p.add_argument("--log", help="also append the traffic to this file")
    p.add_argument("--ready-file", help='write "<serial port> <tcp port>" to this file once listening')
    p.add_argument("--auto-resize", action="store_true",
                   help="send `stty cols/rows` of this terminal to the device at start and on resize")
    p.add_argument("--alias-file", help='glob of JSON files {"port": N, "name": "..."}, one per SSH tunnel')
    p.add_argument("--console-log-dir",
                   help="also keep a readable console log here, named <date>_<time>_<port>.log")
    p.add_argument("--console", action="store_true",
                   help="be a serial terminal too: show the device's output and send what you type")
    p.add_argument("--backspace", choices=("bs", "del"), default="bs",
                   help="byte to send on Backspace in Windows console mode: bs (0x08, default) or del (0x7f)")
    args = p.parse_args()
    global LOG, CONSOLE
    if args.log:
        LOG = open(args.log, "a", encoding="utf-8")
    CONSOLE = args.console and sys.stdin.isatty()
    global CLOG
    if args.console_log_dir:
        try:
            os.makedirs(args.console_log_dir, exist_ok=True)
            name = datetime.datetime.now().strftime("%Y%m%d_%H%M%S_") + "".join(
                c if c.isalnum() or c in "-_." else "_" for c in args.port) + ".log"
            CLOG = ConsoleLog(os.path.join(args.console_log_dir, name))
        except OSError as e:
            sys.stderr.write(f"Cannot write the console log in {args.console_log_dir}: {e}\n")
            return 5

    ser = serial.serial_for_url(args.port, do_not_open=True)
    ser.baudrate = args.baud
    ser.timeout = 0.2
    try:
        ser.open()
    except serial.SerialException as e:
        reason = str(e)
        if "PermissionError" in reason or "Access is denied" in reason:
            reason = "port is in use by another program (access denied)"
        elif "FileNotFoundError" in reason:
            reason = "port does not exist (unplugged?)"
        sys.stderr.write(f"Cannot open {args.port}: {reason}\n")
        return 2
    if tolerate_missing_modem_lines(ser):
        emit("note: port has no modem control lines, ignoring them")

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        srv.bind((args.listen, args.tcp_port))
    except OSError as e:
        ser.close()
        sys.stderr.write(f"Cannot listen on TCP port {args.tcp_port}: {e.strerror or e} (already used by another bridge?)\n")
        return 3
    srv.listen(8)
    args.tcp_port = srv.getsockname()[1]
    if args.ready_file:
        with open(args.ready_file, "w", encoding="utf-8") as f:
            f.write(f"{args.port} {args.tcp_port}\n")
    srv.settimeout(1.0)

    hub = Hub(ser, args.hex)
    emit(f"sharing {args.port} @ {args.baud} on {args.listen}:{args.tcp_port}"
         + ("  |  type here to talk to the device, Ctrl+] quits" if CONSOLE else ""))
    if CLOG:
        emit(f"console log: {CLOG.path}")
    threading.Thread(target=hub.serial_reader, daemon=True).start()

    def accept_loop(listener=None, name=None):
        listener = listener or srv
        while hub.alive:
            try:
                sock, addr = listener.accept()  # timeout so the loop can stop
            except socket.timeout:
                continue
            except OSError:
                return
            sock.settimeout(None)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            who = name or addr[0]
            client = Client(hub, sock, who)
            with hub.clients_lock:
                hub.clients.add(client)
                n = len(hub.clients)
            emit(f"++ workstation connected: {who}{'' if name else f':{addr[1]}'} ({n} connected)")

            def serve(c=client, w=who, s=sock):
                c.run()
                s.close()
                with hub.clients_lock:
                    hub.clients.discard(c)
                    left = len(hub.clients)
                emit(f"-- workstation disconnected: {w} ({left} connected)")

            threading.Thread(target=serve, daemon=True).start()

    # SSH tunnels all arrive from 127.0.0.1, so each gets its own local-only port whose
    # connections carry the workstation's name. The panel lists them in --alias-file.
    def alias_loop():
        opened = {}
        while hub.alive:
            wanted = {}
            for path in glob.glob(args.alias_file):  # one file per tunnel: {"port": N, "name": "..."}
                try:
                    with open(path, encoding="utf-8") as f:
                        a = json.load(f)
                    wanted[str(a["port"])] = a["name"]
                except (OSError, ValueError, KeyError, TypeError):
                    pass
            for port, name in wanted.items():
                if port in opened:
                    continue
                try:
                    lst = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                    lst.bind(("127.0.0.1", int(port)))
                    lst.listen(2)
                    lst.settimeout(1.0)
                except OSError as e:
                    emit(f"!! cannot open tunnel port {port} for {name}: {e}")
                    opened[port] = None
                    continue
                opened[port] = lst
                threading.Thread(target=accept_loop, args=(lst, name), daemon=True).start()
            time.sleep(0.5)

    if args.alias_file:
        threading.Thread(target=alias_loop, daemon=True).start()

    # Keep the device's idea of the terminal size in step with this terminal: once at start,
    # then whenever the window is resized (after a quiet moment, not in the middle of typing).
    def resize_loop():
        import shutil
        time.sleep(0.8)
        sent = None
        while hub.alive:
            size = shutil.get_terminal_size((0, 0))
            if size.columns > 0 and size != sent and time.monotonic() - hub.last_input > 1.5:
                hub.send_size(size.columns, size.lines)
                sent = size
            time.sleep(1.0)

    if args.auto_resize and CONSOLE:
        threading.Thread(target=resize_loop, daemon=True).start()

    try:
        if CONSOLE:
            threading.Thread(target=accept_loop, daemon=True).start()
            if os.name == "nt":
                keyboard_windows(hub, args.backspace)
            else:
                keyboard_posix(hub)
        else:
            accept_loop()
    except KeyboardInterrupt:
        pass
    finally:
        hub.alive = False
        try:
            ser.close()
        finally:
            srv.close()
            if CLOG:
                CLOG.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
