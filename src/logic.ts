// Pure helpers shared by the worker and the panel (no Node, no Orca calls), so tests can run them.
import { type Lang, STRINGS } from './i18n'
import type { BridgeConfig, BridgeForm, BridgeRun } from './protocol'

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export const BAUDS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600]
export const DEFAULT_BAUD = 115200

/** sharing: every chosen workstation has its port; partial: one is connecting or failed; starting /
 *  stopping: a person's start or stop is running; error: stopped by an error; stopped. */
export type Kind = 'sharing' | 'partial' | 'starting' | 'stopping' | 'error' | 'stopped'

export const KIND_TONE: Record<Kind, Tone> = {
  sharing: 'success',
  partial: 'warning',
  starting: 'accent',
  stopping: 'neutral',
  error: 'danger',
  stopped: 'neutral'
}

export function bridgeKind(b: BridgeConfig, run: BridgeRun | undefined): Kind {
  if (run?.busy === 'start') return 'starting'
  if (run?.busy === 'stop') return 'stopping'
  if (!run?.running) return run?.error ? 'error' : 'stopped'
  const hosts = b.hosts.map((h) => run.hosts[h]?.status)
  return hosts.every((s) => s === 'connected') ? 'sharing' : 'partial'
}

/** The virtual port a workstation gets for a COM port: COM45 -> ~/dev/ttyUART45. */
export function linkFor(port: string, id: string): string {
  const n = /(\d+)\D*$/.exec(port)?.[1]
  return `~/dev/ttyUART${n ?? `x${id}`}`
}

/** A host name as a file-name part. */
export const safeName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'host'

/** One argument for a PowerShell command line: a single-quoted literal. */
export const psQuote = (s: string): string => `'${s.replace(/'/g, "''")}'`

const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d)

/** A config.json bridge as the panel sees it; anything missing gets its default. */
export function viewBridge(raw: Record<string, unknown>): BridgeConfig {
  const baud = Number(raw.baud)
  const hosts = Array.isArray(raw.hosts) ? raw.hosts : []
  return {
    id: String(raw.id ?? ''),
    port: String(raw.port ?? ''),
    baud: Number.isInteger(baud) && baud > 0 ? baud : DEFAULT_BAUD,
    hex: bool(raw.hex, false),
    backspace: raw.backspace === 'del' ? 'del' : 'bs',
    autoResize: bool(raw.autoResize, true),
    consoleLog: bool(raw.consoleLog, true),
    hosts: [...new Set(hosts.map(String).filter(Boolean))]
  }
}

/** The next free id. */
export function newId(bridges: readonly { id: string }[]): string {
  return String(Math.max(0, ...bridges.map((b) => parseInt(b.id, 10) || 0)) + 1)
}

/** A Windows port name (COM45, com0com's CNCA0), \\.\ form, or an rfc2217:// / socket:// URL. */
const PORT_RE = /^([A-Za-z][A-Za-z0-9_]{0,31}|\\\\\.\\[A-Za-z0-9_]+|rfc2217:\/\/[\w.-]+:\d+|socket:\/\/[\w.-]+:\d+)$/i

/** Checks the form; `others` are the other bridges (a COM port can be shared once). */
export function checkForm(
  f: BridgeForm,
  others: readonly BridgeConfig[],
  lang: Lang
): { error: string } | { value: Omit<BridgeConfig, 'id'> } {
  const m = STRINGS[lang]
  const port = f.port.trim()
  const baud = Number(f.baud.trim())
  if (!port) return { error: m.needPort }
  if (!PORT_RE.test(port)) return { error: m.badPort }
  if (!Number.isInteger(baud) || baud < 50 || baud > 12_000_000) return { error: m.badBaud }
  if (others.some((b) => b.port.toLowerCase() === port.toLowerCase())) return { error: m.portTaken(port) }
  return {
    value: {
      port: /^com\d+$/i.test(port) ? port.toUpperCase() : port,
      baud,
      hex: f.hex,
      backspace: f.backspace === 'del' ? 'del' : 'bs',
      autoResize: f.autoResize,
      consoleLog: f.consoleLog,
      hosts: [...new Set(f.hosts)]
    }
  }
}

/** The status bar item: how many bridges are shared, coloured by the worst of them. */
export function summarize(
  bridges: readonly BridgeConfig[],
  runs: Readonly<Record<string, BridgeRun>>,
  lang: Lang
): { text: string; tone: Tone; tooltip: string } {
  const m = STRINGS[lang]
  const kinds = bridges.map((b) => ({ b, k: bridgeKind(b, runs[b.id]) }))
  const on = kinds.filter(({ k }) => k !== 'stopped')
  const tone: Tone = on.some(({ k }) => k === 'error')
    ? 'danger'
    : on.some(({ k }) => k === 'partial')
      ? 'warning'
      : on.some(({ k }) => k === 'sharing')
        ? 'success'
        : 'neutral'
  const lines = kinds.map(({ b, k }) => `${b.port || '?'}: ${m.kind[k]}`)
  if (!bridges.length) lines.push(m.noBridges)
  const shared = kinds.filter(({ k }) => k === 'sharing' || k === 'partial').length
  return { text: shared ? `UART ${shared}` : 'UART', tone, tooltip: `UART Bridge\n${lines.join('\n')}` }
}

/** What to tell an AI agent on the workstation to check the virtual port. */
export function agentPrompt(link: string, baud: number): string {
  return `Test whether the virtual serial port ${link} (baud ${baud}) on this machine can talk to the device in both directions:
1. Open os.path.expanduser("${link}") with python3 + pyserial, baudrate=${baud}, timeout=2.
2. Send b"\\r", read for 2 seconds and print the reply with repr() to confirm the device answers.
3. Report whether a reply arrived and the rough latency. Do not send reboot, shutdown or any command that changes the device; close the port when done.`
}

export interface Workspace {
  id: string
  name: string
  path: string
  lastActivityAt: number
}

const normPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/**
 * The workspace for console terminals. `wanted` (the consoleWorkspace setting) matches a name as shown
 * in Orca's sidebar (case-insensitive), a folder path, or an id; blank takes the latest activity.
 * Several matches (two checkouts called "main") also go by latest activity. Null: nothing matches.
 */
export function chooseWorkspace(list: Workspace[], wanted: string): Workspace | null {
  const w = wanted.trim()
  const k = w.toLowerCase()
  const matches = !w
    ? list
    : list.filter((x) => x.id === w || x.name.toLowerCase() === k || normPath(x.path) === normPath(w))
  return [...matches].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0] ?? null
}
