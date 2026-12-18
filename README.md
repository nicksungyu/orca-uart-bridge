# UART Bridge

An [Orca](https://github.com/stablyai/orca) plugin. **Windows only.**

[繁體中文](README.zh-TW.md)

UART Bridge shares this Windows PC's COM ports with remote Linux workstations. Each shared port gets
a serial console in an Orca terminal on this PC, and shows up on every workstation you pick as a
virtual serial port, `~/dev/ttyUART<N>` (`<N>` is the COM number), that any serial tool can open.

## Requirements

- Windows, with Python 3 and the OpenSSH client (`ssh`) on `PATH`.
- [pyserial](https://pypi.org/project/pyserial/) on this PC. The panel offers to install it.
- Orca 1.4.274 or later.
- Workstations added as SSH hosts in Orca, which you can log in to with an SSH key (`BatchMode=yes`,
  so no password prompts), with `python3` installed. pyserial is installed there for your account
  when missing.

## Install

```sh
orca plugin install nicksungyu/orca-uart-bridge
```

Orca lists what the plugin may do and asks you to approve it.

## Features

- Several COM ports at once, each with its own speed and list of workstations.
- Serial console in an Orca terminal: type to the device and see its output on this PC, also while
  workstations use the port.
- Virtual serial port on each workstation, e.g. `picocom -b 921600 ~/dev/ttyUART45`.
- Console options: HEX view, Backspace sends BS or DEL, auto resize (sends `stty rows/cols` when the
  terminal size changes), console log (saved under `%USERPROFILE%\.orca-uart\logs`).
- Panel: each port's state and route (this PC's console, then each workstation and its virtual port),
  start / stop, open the console, add / edit / delete, retry one workstation.
- Status bar item **UART**: green = sharing, yellow = a workstation is not connected, red = stopped by
  an error. Hover for each port; click to open the panel.
- Notifies you when a port stops or a workstation fails to connect.
- Command palette: **UART Bridge: Open panel**.
- Settings (Settings → Plugins → UART Bridge): language (follow Orca, English or Traditional
  Chinese), Python path, console workspace (the Orca workspace whose terminals hold the consoles, by
  its sidebar name or folder path; blank uses the workspace you are looking at when the port starts).

## How it works

Starting a port opens an Orca terminal that runs `python/uart_server.py`. It opens the COM port,
draws the console, and serves the port as RFC 2217 on `127.0.0.1` only.

For each workstation the worker (`src/worker.ts`) then:

1. Runs a setup script over `ssh host python3 -`. It copies `uart_client.py` to `~/.orca-uart/`,
   creates a socket folder only your account can open, removes stale sockets and installs pyserial
   when missing.
2. Starts `ssh -tt -R <socket>:127.0.0.1:<port> host python3 ~/.orca-uart/uart_client.py ...`. The
   client turns the tunnel into a pseudo terminal and links it to `~/dev/ttyUART<N>`.

Stopping a port, or closing its terminal, ends the ssh sessions and removes the link.

Settings live in `%USERPROFILE%\.orca-uart\config.json`, outside the plugin folder so saving doesn't
reload the plugin. Running ports are recorded in `state.json` next to it, so a reloaded worker picks
them up again.

## Development

```sh
orca plugin validate .
orca plugin test .            # src/*.test.ts(x)
orca plugin check .           # draws the panel once per src/panel.check.ts scenario
orca plugin dev load . --approve <fingerprint>
orca plugin logs local.uart-bridge
orca plugin dev request . uart.snapshot
```

## License

[MIT](LICENSE)
