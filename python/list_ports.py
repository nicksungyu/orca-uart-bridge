"""Print every serial port as JSON: [{"device", "desc", "virtual"}].

pyserial's list_ports misses com0com and other virtual ports on Windows, so
the registry's SERIALCOMM map (every port the system knows) is merged in.
"""
import json
import os
import re
import sys

ports = {}
try:
    from serial.tools import list_ports
    for p in list_ports.comports():
        ports[p.device] = {"device": p.device, "desc": p.description or "", "virtual": False}
except ImportError:
    print("NOPYSERIAL")
    sys.exit(0)

if os.name == "nt":
    try:
        import winreg
        key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DEVICEMAP\SERIALCOMM")
        devmap = {}
        i = 0
        while True:
            try:
                name, value, _ = winreg.EnumValue(key, i)
            except OSError:
                break
            devmap[name] = value
            i += 1
        for name, com in devmap.items():
            m = re.match(r"\\Device\\com0com([12])(\d+)$", name)
            if m:
                side, n = m.groups()
                peer = devmap.get(f"\\Device\\com0com{'2' if side == '1' else '1'}{n}")
                desc = f"com0com {'A' if side == '1' else 'B'}{n}" + (f" (paired with {peer})" if peer else "")
                ports[com] = {"device": com, "desc": desc, "virtual": True}
            elif com not in ports:
                ports[com] = {"device": com, "desc": name.rsplit("\\", 1)[-1], "virtual": True}
    except OSError:
        pass


def order(p):
    m = re.match(r"([A-Za-z/]*?)(\d+)$", p["device"])
    return (p["virtual"], m.group(1) if m else p["device"], int(m.group(2)) if m else 0)


print(json.dumps(sorted(ports.values(), key=order)))
