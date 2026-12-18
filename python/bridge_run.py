"""Run uart_server.py; if it fails, save the error for the panel and keep the tab open.

    python bridge_run.py <error-file> <pid-file> python uart_server.py COM3 ...

The pid file holds this process's pid, so the plugin can tell whether the bridge still runs.
"""
import os
import subprocess
import sys

err_file, pid_file, cmd = sys.argv[1], sys.argv[2], sys.argv[3:]
with open(pid_file, "w", encoding="utf-8") as f:
    f.write(str(os.getpid()))
try:
    p = subprocess.Popen(cmd, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
    err = p.stderr.read()
    code = p.wait()
except KeyboardInterrupt:
    sys.exit(0)
if err:
    sys.stderr.write(err)
if code:
    lines = [l for l in err.strip().splitlines() if l.strip()]
    with open(err_file, "w", encoding="utf-8") as f:
        f.write(lines[-1] if lines else f"uart_server.py exited with code {code}")
    try:
        input("\nBridge stopped with an error. Press Enter to close...")
    except (KeyboardInterrupt, EOFError):
        pass
sys.exit(code)
