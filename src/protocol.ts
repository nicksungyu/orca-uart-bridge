// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Lang } from './i18n'

/** One shared COM port, as saved in ~/.orca-uart/config.json. */
export type BridgeConfig = {
  id: string
  port: string
  baud: number
  /** Show the traffic as hex in the console. */
  hex: boolean
  /** Byte the console sends for Backspace: 0x08 or 0x7f. */
  backspace: 'bs' | 'del'
  /** Send `stty cols/rows` to the device when the console's size changes. */
  autoResize: boolean
  /** Keep a readable log of the console in ~/.orca-uart/logs. */
  consoleLog: boolean
  /** Orca SSH hosts (by name) that get a virtual port while it is shared. */
  hosts: string[]
}

/** The form the panel sends to add (id null) or change a bridge. */
export type BridgeForm = Omit<BridgeConfig, 'id' | 'baud'> & { id: string | null; baud: string }

export type HostStatus = 'connecting' | 'connected' | 'error'
/** A workstation's end of a shared bridge. */
export type HostRun = { status: HostStatus; error: string | null }
/** A bridge's run state. */
export type BridgeRun = {
  /** Sharing: uart_server.py runs in an Orca terminal. */
  running: boolean
  /** Starting or stopping right now. */
  busy: 'start' | 'stop' | null
  /** Why it stopped, or why it could not start. */
  error: string | null
  hosts: Record<string, HostRun>
}

export type SerialPort = { device: string; desc: string; virtual: boolean }
/** An SSH host Orca knows. */
export type OrcaHost = { name: string; connected: boolean }

/** Everything the panel draws. */
export type Snapshot = {
  bridges: BridgeConfig[]
  runs: Record<string, BridgeRun>
  /** Serial ports on this PC; null before the first listing. */
  ports: SerialPort[] | null
  /** Why ports could not be listed (python or pyserial missing). */
  portsError: string | null
  /** True when the listing failed only because pyserial is missing, so the panel can offer to install it. */
  needsPyserial: boolean
  hosts: OrcaHost[]
  hostsError: string | null
  configPath: string
  configError: string | null
  /** The python in use, once found. */
  python: string | null
  lang: Lang
}

declare module 'orca' {
  interface PluginRequests {
    /** `locale`: Orca's interface language, which the `auto` language setting follows. */
    'uart.snapshot': { input: { locale?: string }; output: Snapshot }
    /** Lists the serial ports and Orca's SSH hosts again. */
    'uart.refresh': { input: null; output: Snapshot }
    'uart.save': { input: BridgeForm; output: Snapshot }
    'uart.remove': { input: { id: string }; output: Snapshot }
    'uart.start': { input: { id: string }; output: Snapshot }
    'uart.stop': { input: { id: string }; output: Snapshot }
    /** Connects one workstation again after it failed or dropped. */
    'uart.retryHost': { input: { id: string; host: string }; output: Snapshot }
    /** Shows the bridge's console terminal. */
    'uart.console': { input: { id: string }; output: Snapshot }
    'uart.installPyserial': { input: null; output: Snapshot }
  }
  interface PluginPanelEvents {
    'uart.changed': Snapshot
  }
}
