// The plugin's worker: a separate Node process that Orca keeps running while the plugin is enabled
// (it owns a status bar item). For each shared COM port ("bridge") it
//   - runs python/uart_server.py (through python/bridge_run.py) in an Orca terminal, which is the
//     serial console and an RFC 2217 server on 127.0.0.1;
//   - for each chosen workstation (an Orca SSH host), copies python/uart_client.py there and runs one
//     `ssh -R <socket>:127.0.0.1:<alias port> host python3 uart_client.py ...`: the tunnel ends in a
//     unix socket only this account can open, and the client turns it into ~/dev/ttyUART<N>.
// Settings live in ~/.orca-uart/config.json; state.json remembers what runs, so a restarted worker
// picks the bridges up again.
import type { OrcaWorkerApi } from 'orca/worker'
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Lang, resolveLang, STRINGS, type Strings } from './i18n'
import { checkForm, chooseWorkspace, linkFor, newId, psQuote, safeName, summarize, viewBridge } from './logic'
import type { Workspace } from './logic'
import type { BridgeConfig, BridgeForm, BridgeRun, HostRun, OrcaHost, SerialPort, Snapshot } from './protocol'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PY_DIR = join(ROOT, 'python')
const DATA = join(homedir(), '.orca-uart')
const CONFIG = join(DATA, 'config.json')
const STATE = join(DATA, 'state.json')
const LOGS = join(DATA, 'logs')
const STATUS_ID = 'uart'
const WATCH_MS = 2_000
const READY_MS = 15_000
const HOST_MS = 30_000

type Json = Record<string, unknown>

/** The interface text in use, also for the helpers below; set from the `language` setting. */
let msgs: Strings = STRINGS.en

// ---- processes ----

// A plugin worker gets a trimmed environment; PowerShell, python and ssh need these as well.
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const has = (k: string) => Object.keys(env).some((x) => x.toUpperCase() === k.toUpperCase() && env[x])
  const put = (k: string, v: string) => {
    if (!has(k)) env[k] = v
  }
  const home = homedir()
  const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  put('USERPROFILE', home)
  put('HOMEDRIVE', home.slice(0, 2))
  put('HOMEPATH', home.slice(2))
  put('SystemRoot', sysRoot)
  put('windir', sysRoot)
  put('SystemDrive', sysRoot.slice(0, 2))
  put('ComSpec', join(sysRoot, 'System32', 'cmd.exe'))
  put('PATHEXT', '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC;.PY;.PYW')
  put('PYTHONIOENCODING', 'utf-8')
  return env
}

type Result = { code: number; text: string; stdout: string }

/** Runs a program to the end (stdout and stderr together in `text`). `input` is written to stdin. */
function runProgram(program: string, args: string[], timeoutMs: number, input?: string): Promise<Result> {
  return new Promise((resolve) => {
    let text = ''
    let stdout = ''
    let done = false
    const finish = (code: number, extra = '') => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, text: (text + extra).replace(/\r\n/g, '\n'), stdout: stdout.replace(/\r\n/g, '\n') })
    }
    let child: ChildProcess
    try {
      child = spawn(program, args, { env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: -1, text: msgs.cannotRun(program, String(e)), stdout: '' })
      return
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => {
      text += d
      stdout += d
    })
    child.stderr?.on('data', (d: string) => (text += d))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input ?? '')
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      finish(-1, `\n${msgs.timedOut(timeoutMs / 1000)}`)
    }, timeoutMs)
    child.on('error', (e: Error) => finish(-1, `\n${msgs.cannotRun(program, e.message)}`))
    child.on('close', (code: number | null) => finish(code ?? -1))
  })
}

const alive = (pid: number | null | undefined): boolean => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Ends a process and its children (bridge_run.py -> uart_server.py). */
async function killTree(pid: number | null | undefined): Promise<void> {
  if (!pid || !alive(pid)) return
  await runProgram('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 15_000)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A free TCP port on 127.0.0.1. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      const port = typeof a === 'object' && a ? a.port : 0
      s.close(() => (port ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

const readText = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}
const remove = (p: string) => {
  try {
    rmSync(p, { force: true })
  } catch {}
}
function writeJson(p: string, value: unknown): void {
  const tmp = `${p}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(tmp, p)
}

// ---- scripts sent to python ----

/** Tries to open the port once, so a busy or missing port is reported before a terminal opens. */
const PREFLIGHT = `import sys, serial
try:
    s = serial.serial_for_url(sys.argv[1], do_not_open=True)
    s.baudrate = int(sys.argv[2])
    s.open()
    s.close()
except Exception as e:
    r = str(e)
    if "PermissionError" in r or "Access is denied" in r:
        print("BUSY")
    elif "FileNotFoundError" in r:
        print("MISSING")
    else:
        print("ERR " + r)
`

/** Run on the workstation with `python3 -`: saves uart_client.py, makes the private socket folder
 *  (dropping sockets whose ssh has gone) and installs pyserial if needed. Prints "OK <script> <dir>". */
const hostSetup = (clientB64: string) => `import base64, os, subprocess, sys
d = os.path.expanduser("~/.orca-uart")
os.makedirs(d, exist_ok=True)
path = os.path.join(d, "uart_client.py")
with open(path, "wb") as f:
    f.write(base64.b64decode("${clientB64}"))
sock = os.path.join(d, "sock")
os.makedirs(sock, mode=0o700, exist_ok=True)
os.chmod(sock, 0o700)
try:
    live = {l.split()[7] for l in open("/proc/net/unix").readlines()[1:] if len(l.split()) > 7}
except OSError:
    live = None
for n in os.listdir(sock):
    p = os.path.join(sock, n)
    if live is not None and n.endswith(".sock") and p not in live:
        try:
            os.remove(p)
        except OSError:
            pass
try:
    import serial
except ImportError:
    r = subprocess.run([sys.executable, "-m", "pip", "install", "--user", "pyserial"], capture_output=True, text=True)
    if r.returncode:
        out = (r.stderr or r.stdout).strip().splitlines()
        print("NOPYSERIAL " + (out[-1] if out else ""))
        sys.exit(0)
print("OK " + path + " " + sock)
`

// ---- the worker ----

/** `gen` tells a later attempt for the same workstation from an earlier one still finishing. */
type HostLive = HostRun & { proc: ChildProcess | null; pid: number | null; closing: boolean; gen: number; sock?: string }
type Live = {
  port: string
  pid: number | null
  terminal: string | null
  hosts: Map<string, HostLive>
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  mkdirSync(DATA, { recursive: true })
  const setting = async <T>(key: string, fallback: T): Promise<T> => {
    try {
      const v = await orca.settings.get(key)
      return (v === undefined || v === null || v === '' ? fallback : v) as T
    } catch {
      return fallback
    }
  }

  let stopped = false
  let hostGen = 0
  const live = new Map<string, Live>()
  const busy = new Map<string, 'start' | 'stop'>()
  const errors = new Map<string, string>()
  let ports: SerialPort[] | null = null
  let portsError: string | null = null
  let needsPyserial = false
  let hosts: OrcaHost[] = []
  let hostsError: string | null = null
  let python: string | null = null
  let lang: Lang = 'en'
  let uiLocale = Intl.DateTimeFormat().resolvedOptions().locale

  async function refreshLang(): Promise<boolean> {
    const next = resolveLang(await setting('language', 'auto'), uiLocale)
    msgs = STRINGS[next]
    if (next === lang) return false
    lang = next
    return true
  }

  // ---- config ----

  function readConfig(): { bridges: BridgeConfig[]; error: string | null } {
    const text = readText(CONFIG)
    if (text === null) return { bridges: [], error: null }
    try {
      const raw = JSON.parse(text) as Json
      const list = Array.isArray(raw.bridges) ? raw.bridges : []
      return { bridges: list.filter((b) => b && typeof b === 'object').map((b) => viewBridge(b as Json)), error: null }
    } catch (e) {
      return { bridges: [], error: msgs.cannotRead(CONFIG, (e as Error).message) }
    }
  }
  const writeConfig = (bridges: BridgeConfig[]) => writeJson(CONFIG, { bridges })
  const bridgeOf = (id: string) => readConfig().bridges.find((b) => b.id === id)

  /** What runs, so a restarted worker can pick it up. */
  function saveState(): void {
    const out: Json = {}
    for (const [id, l] of live) {
      out[id] = { pid: l.pid, terminal: l.terminal, hostPids: [...l.hosts.values()].map((h) => h.pid).filter(Boolean) }
    }
    try {
      writeJson(STATE, out)
    } catch (e) {
      orca.log(`state: ${(e as Error).message}`)
    }
  }

  // ---- snapshot and publish ----

  function runOf(id: string): BridgeRun {
    const l = live.get(id)
    const hostRuns: Record<string, HostRun> = {}
    for (const [name, h] of l?.hosts ?? []) hostRuns[name] = { status: h.status, error: h.error }
    return { running: Boolean(l), busy: busy.get(id) ?? null, error: errors.get(id) ?? null, hosts: hostRuns }
  }

  function snapshot(): Snapshot {
    const { bridges, error } = readConfig()
    const runs: Record<string, BridgeRun> = {}
    for (const b of bridges) runs[b.id] = runOf(b.id)
    return {
      bridges,
      runs,
      ports,
      portsError,
      needsPyserial,
      hosts,
      hostsError,
      configPath: CONFIG,
      configError: error,
      python,
      lang
    }
  }

  async function publish(): Promise<void> {
    if (stopped) return
    const s = snapshot()
    const sum = summarize(s.bridges, s.runs, lang)
    try {
      await orca.host.call('statusBar.update', { id: STATUS_ID, text: sum.text, tone: sum.tone, tooltip: sum.tooltip, icon: 'plug' })
    } catch (e) {
      orca.log(`statusBar.update: ${(e as Error).message}`)
    }
    try {
      orca.panels.post('uart.changed', s)
    } catch {}
  }

  async function notify(title: string, body: string): Promise<void> {
    try {
      await orca.host.call('notifications.show', { title, body })
    } catch {}
  }

  // ---- python ----

  /** The python to use: the setting, else python or py -3 on PATH (not the Microsoft Store stub). */
  async function findPython(): Promise<string | null> {
    if (python && existsSync(python)) return python
    const custom = String(await setting('pythonPath', '')).trim().replace(/^"(.*)"$/, '$1')
    const tries: string[][] = custom ? [[custom]] : [['python'], ['py', '-3']]
    for (const t of tries) {
      const r = await runProgram(t[0], [...t.slice(1), '-c', 'import sys; print(sys.executable)'], 20_000)
      const exe = r.stdout.trim().split('\n').pop()?.trim() ?? ''
      if (r.code === 0 && exe && existsSync(exe) && !/WindowsApps/i.test(exe)) return (python = exe)
    }
    return null
  }

  async function listPorts(): Promise<void> {
    const py = await findPython()
    if (!py) {
      ports = []
      portsError = msgs.noPython
      needsPyserial = false
      return
    }
    const r = await runProgram(py, [join(PY_DIR, 'list_ports.py')], 30_000)
    const out = r.stdout.trim()
    needsPyserial = out === 'NOPYSERIAL'
    if (needsPyserial) {
      ports = []
      portsError = msgs.noPyserial
    } else if (r.code !== 0) {
      ports = []
      portsError = msgs.listFailed(r.text.trim() || `exit ${r.code}`)
    } else {
      try {
        ports = JSON.parse(out || '[]') as SerialPort[]
        portsError = null
      } catch (e) {
        ports = []
        portsError = msgs.listFailed((e as Error).message)
      }
    }
  }

  // ---- orca CLI ----

  function orcaClis(): string[] {
    const list: string[] = []
    if (process.env.ORCA_CLI_COMMAND) list.push(process.env.ORCA_CLI_COMMAND)
    const beside = join(dirname(process.execPath), 'resources', 'bin', 'orca.exe')
    if (existsSync(beside)) list.push(beside)
    const local = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (existsSync(local)) list.push(local)
    list.push('orca.exe')
    return [...new Set(list)]
  }
  /** Runs the orca CLI with --json; `result` is its result, or null with `error` set. */
  async function orcaCli(args: string[], timeoutMs = 30_000): Promise<{ result: Json | null; error: string | null }> {
    let error = ''
    for (const cli of orcaClis()) {
      const r = await runProgram(cli, [...args, '--json'], timeoutMs)
      if (/ENOENT|cannot run|無法執行/i.test(r.text) && r.code !== 0) {
        error = r.text.trim()
        continue
      }
      try {
        const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) as Json
        if (j.ok === false) return { result: null, error: String((j.error as Json)?.message ?? r.text.trim()) }
        return { result: (j.result as Json) ?? j, error: null }
      } catch {
        return { result: null, error: r.text.trim() || `exit ${r.code}` }
      }
    }
    return { result: null, error: error || msgs.cannotRun('orca', 'not found') }
  }

  async function listHosts(): Promise<void> {
    const { result, error } = await orcaCli(['host', 'list'])
    if (!result) {
      hostsError = msgs.hostsFailed(error ?? '')
      return
    }
    const list = (result.hosts as Json[] | undefined) ?? []
    const seen = new Set<string>()
    hosts = list
      .filter((h) => h.kind === 'ssh' && typeof h.name === 'string')
      .map((h) => ({ name: String(h.name), connected: h.connected === true }))
      .filter((h) => !seen.has(h.name) && seen.add(h.name))
    hostsError = null
  }

  // ---- start / stop ----

  const files = (id: string) => ({
    ready: join(DATA, `ready-${id}.txt`),
    error: join(DATA, `last_error-${id}.txt`),
    pid: join(DATA, `pid-${id}.txt`),
    alias: (host: string) => join(DATA, `tunnel-${id}-${safeName(host)}.json`),
    aliasGlob: join(DATA, `tunnel-${id}-*.json`)
  })
  function clearAliases(id: string): void {
    for (const n of readdirSync(DATA)) if (n.startsWith(`tunnel-${id}-`) && n.endsWith('.json')) remove(join(DATA, n))
  }

  async function start(id: string): Promise<void> {
    const b = bridgeOf(id)
    if (!b || live.has(id) || busy.has(id)) return
    busy.set(id, 'start')
    errors.delete(id)
    await publish()
    try {
      const err = await startBridge(b)
      if (err) {
        errors.set(id, err)
        await notify(msgs.startFailTitle(b.port), err)
      }
    } catch (e) {
      errors.set(id, String((e as Error)?.message ?? e))
    } finally {
      busy.delete(id)
      saveState()
      await publish()
    }
    const l = live.get(id)
    if (l) for (const h of b.hosts) void connectHost(id, h)
  }

  /**
   * The worker runs in the home folder, which can match several workspaces, so `--worktree active`
   * is ambiguous here. Use the consoleWorkspace setting, else the workspace in focus, else the one
   * with the latest activity.
   */
  async function pickWorktree(): Promise<{ selector: string } | { error: string }> {
    const wanted = String(await setting('consoleWorkspace', '')).trim()
    const { result } = await orcaCli(['worktree', 'list'])
    const list: Workspace[] = (Array.isArray(result?.worktrees) ? (result.worktrees as Json[]) : [])
      .filter((w) => !w.isArchived && typeof w.id === 'string')
      .map((w) => ({
        id: String(w.id),
        name: String(w.displayName ?? ''),
        path: String(w.path ?? ''),
        lastActivityAt: Number(w.lastActivityAt ?? 0)
      }))
    if (!list.length) return { selector: 'active' }
    if (!wanted) {
      try {
        const ctx = await orca.host.call('workspace.readContext', {})
        const focused = ctx?.workspaceId && list.find((w) => w.id === ctx.workspaceId)
        if (focused) return { selector: `id:${focused.id}` }
        if (ctx?.workspaceId) orca.log(`focused workspace ${ctx.workspaceId} is not in orca worktree list`)
      } catch (e) {
        orca.log(`workspace.readContext: ${(e as Error)?.message ?? e}`)
      }
    }
    const best = chooseWorkspace(list, wanted)
    if (best) return { selector: `id:${best.id}` }
    const names = [...new Set(list.map((w) => w.name).filter(Boolean))].join(', ')
    return { error: msgs.workspaceNotFound(wanted, names) }
  }

  /** Starts the console terminal; returns why it could not, or null. */
  async function startBridge(b: BridgeConfig): Promise<string | null> {
    const py = await findPython()
    if (!py) return msgs.noPython
    const pf = await runProgram(py, ['-c', PREFLIGHT, b.port, String(b.baud)], 30_000)
    const res = pf.stdout.trim() || (pf.code ? pf.text.trim() || `exit ${pf.code}` : '')
    if (/No module named .?serial/.test(res)) return msgs.noPyserial
    if (res) {
      const why = res === 'BUSY' ? msgs.portBusy : res === 'MISSING' ? msgs.portMissing : res.replace(/^ERR /, '')
      return msgs.cannotOpen(b.port, why)
    }
    const f = files(b.id)
    for (const p of [f.ready, f.error, f.pid]) remove(p)
    clearAliases(b.id)
    mkdirSync(LOGS, { recursive: true })
    const args = [
      py, join(PY_DIR, 'bridge_run.py'), f.error, f.pid,
      py, join(PY_DIR, 'uart_server.py'), b.port,
      '--baud', String(b.baud), '--listen', '127.0.0.1', '--tcp-port', '0', '--console',
      '--ready-file', f.ready, '--alias-file', f.aliasGlob
    ]
    if (b.consoleLog) args.push('--console-log-dir', LOGS)
    if (b.autoResize) args.push('--auto-resize')
    if (b.backspace === 'del') args.push('--backspace', 'del')
    if (b.hex) args.push('--hex')
    const command = `& ${args.map(psQuote).join(' ')}`
    const where = await pickWorktree()
    if ('error' in where) return where.error
    const { result, error } = await orcaCli(
      ['terminal', 'create', '--worktree', where.selector, '--shell', 'powershell.exe', '--title', b.port, '--command', command],
      60_000
    )
    const terminal = String((result?.terminal as Json | undefined)?.handle ?? '')
    if (!terminal) return /worktree|workspace/i.test(error ?? '') ? `${msgs.noWorkspace} (${error})` : msgs.terminalFailed(error ?? '')
    for (let t = 0; t < READY_MS; t += 300) {
      const e = readText(f.error)?.trim()
      if (e) return e
      if (readText(f.ready)) {
        const pid = parseInt(readText(f.pid) ?? '', 10) || null
        live.set(b.id, { port: b.port, pid, terminal, hosts: new Map() })
        return null
      }
      await sleep(300)
    }
    return msgs.notReady
  }

  async function stop(id: string, why: string | null = null): Promise<void> {
    const l = live.get(id)
    if (!l || busy.get(id) === 'stop') return
    busy.set(id, 'stop')
    await publish()
    try {
      for (const name of [...l.hosts.keys()]) disconnectHost(id, name)
      await killTree(l.pid)
      if (l.terminal) await orcaCli(['terminal', 'close', '--terminal', l.terminal], 20_000)
    } finally {
      live.delete(id)
      clearAliases(id)
      busy.delete(id)
      if (why) errors.set(id, why)
      saveState()
      await publish()
    }
  }

  // ---- workstations ----

  function setHost(id: string, name: string, patch: Partial<HostLive>): HostLive | null {
    const l = live.get(id)
    if (!l) return null
    const h = l.hosts.get(name) ?? { status: 'connecting', error: null, proc: null, pid: null, closing: false, gen: 0 }
    Object.assign(h, patch)
    l.hosts.set(name, h)
    return h
  }

  function disconnectHost(id: string, name: string): void {
    const h = live.get(id)?.hosts.get(name)
    if (!h) return
    h.closing = true
    try {
      h.proc?.kill()
    } catch {}
    live.get(id)?.hosts.delete(name)
    remove(files(id).alias(name))
    if (h.sock) void cleanHost(name, h.sock, linkFor(live.get(id)?.port ?? bridgeOf(id)?.port ?? '', id))
  }

  /**
   * Killing ssh on Windows can end the session before the client removes its link, and sshd leaves
   * the tunnel socket behind. Remove both, unless another client has taken over the link.
   */
  async function cleanHost(name: string, sock: string, link: string): Promise<void> {
    const base = link.split('/').pop() ?? ''
    if (!/^[\w.-]+$/.test(base) || !/^[\w./~-]+$/.test(sock)) return
    const script =
      `sleep 1; rm -f ${sock}; L=$HOME/dev/${base}; ` +
      `if [ -L $L ] && ! pgrep -f '[u]art_client\\.py .*/${base}( |$)' >/dev/null; then rm -f $L; fi`
    await runProgram('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', name, script], 30_000)
  }

  async function connectHost(id: string, name: string): Promise<void> {
    const b = bridgeOf(id)
    if (!b || !live.has(id)) return
    disconnectHost(id, name)
    const gen = ++hostGen
    setHost(id, name, { status: 'connecting', error: null, gen })
    await publish()
    const current = () => live.get(id)?.hosts.get(name)?.gen === gen
    const fail = async (why: string) => {
      if (!current()) return
      const h = setHost(id, name, { status: 'error', error: why, proc: null, pid: null })
      if (!h) return
      saveState()
      await publish()
      await notify(msgs.hostFailTitle(name), why)
    }
    const ssh = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']
    // 1. uart_client.py and pyserial on the workstation.
    const client = readFileSync(join(PY_DIR, 'uart_client.py')).toString('base64')
    const setup = await runProgram('ssh', [...ssh, name, 'python3', '-'], 120_000, hostSetup(client))
    const line = setup.stdout.split('\n').map((l) => l.trim()).find((l) => /^(OK|NOPYSERIAL) /.test(l + ' ')) ?? ''
    if (!current()) return
    if (line.startsWith('NOPYSERIAL')) return fail(msgs.hostNoPyserial(line.slice(11)))
    if (!line.startsWith('OK ')) {
      const last = setup.text.trim().split('\n').slice(-2).join(' ')
      return fail(setup.code === 255 ? msgs.hostSsh(last) : msgs.hostSetupFailed(last || `exit ${setup.code}`))
    }
    const [script, sockDir] = line.slice(3).split(' ')
    // 2. A local port for this workstation; uart_server.py opens it within half a second.
    const alias = await freePort()
    writeJson(files(id).alias(name), { port: alias, name })
    await sleep(1000)
    if (!current()) return
    // 3. One ssh: the tunnel to a private unix socket, and the client that makes the virtual port.
    //    -tt gives the client a terminal, so it is hung up (and removes its link) when ssh ends.
    const sock = `${sockDir}/uart-${id}-${Math.random().toString(36).slice(2, 10)}.sock`
    const args = [
      '-tt', ...ssh, '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      '-R', `${sock}:127.0.0.1:${alias}`, name,
      'python3', script, '--unix', sock, '--baud', String(b.baud), '--link', linkFor(b.port, id)
    ]
    let proc: ChildProcess
    try {
      proc = spawn('ssh', args, { env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      return fail(msgs.cannotRun('ssh', String(e)))
    }
    const h = setHost(id, name, { proc, pid: proc.pid ?? null, closing: false, sock })
    if (!h) {
      proc.kill()
      return
    }
    saveState()
    let out = ''
    const timer = setTimeout(() => {
      if (h.status === 'connecting' && !h.closing) {
        h.closing = true
        proc.kill()
        void fail(msgs.hostTimeout)
      }
    }, HOST_MS)
    const onData = (d: Buffer) => {
      out = (out + d.toString('utf8')).slice(-4000)
      if (h.status === 'connecting' && /virtual port:/.test(out)) {
        h.status = 'connected'
        h.error = null
        clearTimeout(timer)
        void publish()
        void notify(msgs.hostReadyTitle(name), linkFor(b.port, id))
      }
    }
    proc.stdout?.on('data', onData)
    proc.stderr?.on('data', onData)
    proc.on('error', () => {})
    proc.on('close', (code: number | null) => {
      clearTimeout(timer)
      if (h.closing || live.get(id)?.hosts.get(name) !== h) return
      const lines = out.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean)
      const failed = lines.find((l) => l.startsWith('FAILED:'))?.replace(/^FAILED:\s*/, '')
      const why = h.status === 'connected' ? msgs.hostDropped : failed || (code === 255 ? msgs.hostSsh(lines.slice(-2).join(' ')) : lines.slice(-2).join(' ') || `exit ${code}`)
      h.proc = null
      h.pid = null
      void fail(why)
    })
  }

  // ---- watching ----

  let watching = false
  async function watch(): Promise<void> {
    if (watching || stopped) return
    watching = true
    try {
      for (const [id, l] of [...live]) {
        // stop() may have run since the loop started; it owns that port's cleanup.
        if (busy.has(id) || live.get(id) !== l) continue
        const err = readText(files(id).error)?.trim()
        if (!err && alive(l.pid)) continue
        const why = err || msgs.closedByPerson
        orca.log(`${l.port} stopped: ${why}`)
        // The terminal stays open on an error ("Press Enter to close"), so the person can read it.
        for (const name of [...l.hosts.keys()]) disconnectHost(id, name)
        live.delete(id)
        clearAliases(id)
        // Closing the console terminal is a way to stop; only a real error shows as one.
        if (err) errors.set(id, why)
        else errors.delete(id)
        saveState()
        await publish()
        await notify(msgs.stoppedTitle(l.port), why)
      }
    } finally {
      watching = false
    }
  }

  /** After a worker restart: bridges whose server still runs are shared again; their old ssh
   *  processes (from the previous worker) are ended and the workstations connected afresh. */
  async function adopt(): Promise<void> {
    let state: Json = {}
    try {
      state = JSON.parse(readText(STATE) ?? '{}') as Json
    } catch {}
    const { bridges } = readConfig()
    for (const [id, raw] of Object.entries(state)) {
      const s = raw as { pid?: number; terminal?: string; hostPids?: number[] }
      for (const pid of s.hostPids ?? []) await killTree(pid)
      const b = bridges.find((x) => x.id === id)
      if (!b || !alive(s.pid) || readText(files(id).error)) continue
      live.set(id, { port: b.port, pid: s.pid ?? null, terminal: s.terminal ?? null, hosts: new Map() })
    }
    saveState()
    for (const [id] of live) for (const h of bridgeOf(id)?.hosts ?? []) void connectHost(id, h)
  }

  // ---- panel requests ----

  const badParams = (message: string) => Object.assign(new Error(message), { code: 'invalid_params' })

  orca.panels.handle('uart.snapshot', async (input) => {
    if (input?.locale && input.locale !== uiLocale) {
      uiLocale = input.locale
      if (await refreshLang()) await publish()
    }
    return snapshot()
  })
  orca.settings.onDidChange(() => {
    python = null
    void refreshLang().then((changed) => (changed ? publish() : undefined))
  })

  orca.panels.handle('uart.refresh', async () => {
    await Promise.all([listPorts(), listHosts()])
    await publish()
    return snapshot()
  })

  orca.panels.handle('uart.save', async (form: BridgeForm) => {
    const { bridges, error } = readConfig()
    if (error) throw Object.assign(new Error(error), { code: 'conflict' })
    const old = form.id ? bridges.find((b) => b.id === form.id) : undefined
    const checked = checkForm(form, bridges.filter((b) => b.id !== form.id), lang)
    if ('error' in checked) throw badParams(checked.error)
    const next: BridgeConfig = { id: old?.id ?? newId(bridges), ...checked.value }
    writeConfig(old ? bridges.map((b) => (b.id === old.id ? next : b)) : [...bridges, next])
    await publish()
    if (old && live.has(old.id)) {
      const restart = (['port', 'baud', 'hex', 'backspace', 'autoResize', 'consoleLog'] as const).some((k) => old[k] !== next[k])
      if (restart) {
        void stop(old.id).then(() => start(old.id))
      } else {
        for (const h of old.hosts) if (!next.hosts.includes(h)) disconnectHost(old.id, h)
        for (const h of next.hosts) if (!old.hosts.includes(h)) void connectHost(old.id, h)
        saveState()
        await publish()
      }
    }
    return snapshot()
  })

  orca.panels.handle('uart.remove', async ({ id }) => {
    await stop(id)
    writeConfig(readConfig().bridges.filter((b) => b.id !== id))
    errors.delete(id)
    await publish()
    return snapshot()
  })

  orca.panels.handle('uart.start', ({ id }) => {
    void start(id)
    return snapshot()
  })
  orca.panels.handle('uart.stop', ({ id }) => {
    errors.delete(id)
    void stop(id)
    return snapshot()
  })
  orca.panels.handle('uart.retryHost', ({ id, host }) => {
    if (!live.has(id)) throw badParams(msgs.notRunning)
    void connectHost(id, host)
    return snapshot()
  })
  orca.panels.handle('uart.console', async ({ id }) => {
    const t = live.get(id)?.terminal
    if (t) {
      const { error } = await orcaCli(['terminal', 'switch', '--terminal', t])
      if (error) orca.log(`terminal switch: ${error}`)
    }
    return snapshot()
  })
  orca.panels.handle('uart.installPyserial', async () => {
    const py = await findPython()
    if (!py) throw badParams(msgs.noPython)
    const r = await runProgram(py, ['-m', 'pip', 'install', '--user', 'pyserial'], 300_000)
    if (r.code !== 0) throw Object.assign(new Error(msgs.installFailed(r.text.trim().split('\n').slice(-2).join(' '))), { code: 'action_failed' })
    await listPorts()
    await publish()
    return snapshot()
  })

  // ---- commands ----

  orca.commands.register('uart.open', async () => {
    const { result } = await orcaCli(['plugin', 'list'])
    const mine = ((result?.plugins as Json[] | undefined) ?? []).find(
      (p) => /(^|\.)uart-bridge$/.test(String(p.pluginKey)) && ((p.panels as Json[] | undefined) ?? []).some((x) => x.id === 'uart-bridge')
    )
    if (mine) {
      const { error } = await orcaCli(['plugin', 'open', String(mine.pluginKey), '--panel', 'uart-bridge'])
      if (!error) return undefined
      orca.log(`plugin open: ${error}`)
    }
    return summarize(readConfig().bridges, snapshot().runs, lang).tooltip
  })

  // ---- start ----

  await refreshLang()
  await publish()
  await adopt()
  await publish()
  void Promise.all([listPorts(), listHosts()]).then(publish)
  const timer = setInterval(() => void watch(), WATCH_MS)

  deactivateHook = () => {
    stopped = true
    clearInterval(timer)
    // The consoles keep running in their terminals; the workstation ssh processes end with this
    // worker, and the next worker connects them again (see adopt()).
    for (const l of live.values()) {
      for (const h of l.hosts.values()) {
        h.closing = true
        try {
          h.proc?.kill()
        } catch {}
      }
    }
  }
}

let deactivateHook: (() => void) | null = null
export function deactivate(): void {
  deactivateHook?.()
}
