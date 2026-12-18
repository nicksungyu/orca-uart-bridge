// `orca plugin check` renders the panel once per scenario. The worker opens serial ports and ssh
// sessions, which a check must not do, so each scenario answers the panel's requests itself.
import { defineCheck } from 'orca/testing'
import type { Snapshot } from './protocol'

const empty: Snapshot = {
  bridges: [],
  runs: {},
  ports: [{ device: 'COM45', desc: 'USB Serial Port', virtual: false }],
  portsError: null,
  needsPyserial: false,
  hosts: [{ name: 'devbox', connected: true }],
  hostsError: null,
  configPath: 'C:\\Users\\me\\.orca-uart\\config.json',
  configError: null,
  python: 'C:\\Python312\\python.exe',
  lang: 'en'
}

const sharing: Snapshot = {
  ...empty,
  bridges: [
    { id: '1', port: 'COM45', baud: 921600, hex: false, backspace: 'bs', autoResize: true, consoleLog: true, hosts: ['devbox', 'lab'] }
  ],
  runs: {
    1: {
      running: true,
      busy: null,
      error: null,
      hosts: { devbox: { status: 'connected', error: null }, lab: { status: 'error', error: 'ssh: connect to host lab port 22: Connection timed out' } }
    }
  }
}

const stopped: Snapshot = {
  ...sharing,
  runs: { 1: { running: false, busy: null, error: 'Cannot open COM45: Port not found.', hosts: {} } }
}

const requests = (s: Snapshot) => ({ 'uart.snapshot': s, 'uart.refresh': s })

export default defineCheck({
  empty: { requests: requests(empty) },
  sharing: { requests: requests(sharing) },
  sharingZh: { requests: requests({ ...sharing, lang: 'zh' }) },
  error: { requests: requests(stopped) },
  noPyserial: { requests: requests({ ...empty, ports: [], portsError: 'pyserial is missing.', needsPyserial: true }) }
})
