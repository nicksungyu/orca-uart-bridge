// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { BridgeForm, Snapshot } from './protocol'

const base: Snapshot = {
  bridges: [
    { id: '1', port: 'COM45', baud: 921600, hex: false, backspace: 'bs', autoResize: true, consoleLog: true, hosts: ['devbox'] }
  ],
  runs: { 1: { running: true, busy: null, error: null, hosts: { devbox: { status: 'connected', error: null } } } },
  ports: [
    { device: 'COM45', desc: 'USB Serial Port', virtual: false },
    { device: 'COM7', desc: 'USB Serial Port', virtual: false }
  ],
  portsError: null,
  needsPyserial: false,
  hosts: [
    { name: 'devbox', connected: true },
    { name: 'lab', connected: false }
  ],
  hostsError: null,
  configPath: 'C:\\Users\\me\\.orca-uart\\config.json',
  configError: null,
  python: 'C:\\Python312\\python.exe',
  lang: 'en'
}

const requests = (extra: Record<string, unknown> = {}) => ({
  'uart.snapshot': base,
  'uart.refresh': base,
  ...extra
})

test('shows each port, its workstations and their state', async () => {
  const host = mockHost({ requests: requests() })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'COM45' }))
  assert.ok(view.find({ text: 'Sharing' }))
  assert.ok(view.find({ text: '~/dev/ttyUART45' }))
  assert.ok(view.find({ text: 'Connected' }))
  assert.ok(view.find({ type: 'IconButton', label: 'Stop sharing' }))
  assert.ok(view.find({ type: 'IconButton', label: 'Open console' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a failed workstation shows why and can be retried', async () => {
  const retried: unknown[] = []
  const failed: Snapshot = {
    ...base,
    runs: { 1: { running: true, busy: null, error: null, hosts: { devbox: { status: 'error', error: 'ssh: no route' } } } }
  }
  const host = mockHost({
    requests: requests({
      'uart.snapshot': failed,
      'uart.refresh': failed,
      'uart.retryHost': (input: unknown) => {
        retried.push(input)
        return base
      }
    })
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'ssh: no route' }))
  assert.ok(view.find({ text: 'Sharing, a workstation is not connected' }))
  await view.press({ type: 'IconButton', label: 'Retry' })
  assert.deepEqual(retried, [{ id: '1', host: 'devbox' }])
  await view.unmount()
})

test('adds a port with a workstation, showing the worker refusal first', async () => {
  const saved: BridgeForm[] = []
  const empty: Snapshot = { ...base, bridges: [], runs: {} }
  const host = mockHost({
    requests: requests({
      'uart.snapshot': empty,
      'uart.refresh': empty,
      'uart.save': (f: BridgeForm) => {
        if (!f.hosts.length) throw hostError('invalid_params', 'pick a host for this test')
        saved.push(f)
        return base
      }
    })
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'No COM ports yet' }))
  await view.press({ type: 'Button', text: 'Add COM port' })
  await view.press({ type: 'Button', text: 'Save' })
  assert.ok(view.find({ text: /pick a host/ }))
  await view.toggle({ label: 'devbox' })
  await view.press({ type: 'Button', text: 'Save' })
  assert.equal(saved.length, 1)
  assert.equal(saved[0].port, 'COM45')
  assert.equal(saved[0].baud, '115200')
  assert.deepEqual(saved[0].hosts, ['devbox'])
  assert.ok(view.find({ text: 'COM45' }))
  await view.unmount()
})

test('stop and start ask the worker', async () => {
  const asked: string[] = []
  const stopped: Snapshot = { ...base, runs: { 1: { running: false, busy: null, error: null, hosts: {} } } }
  const host = mockHost({
    requests: requests({
      'uart.stop': () => {
        asked.push('stop')
        return stopped
      },
      'uart.start': () => {
        asked.push('start')
        return base
      }
    })
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'IconButton', label: 'Stop sharing' })
  assert.ok(view.find({ text: 'Stopped' }))
  await view.press({ type: 'IconButton', label: 'Start sharing' })
  assert.deepEqual(asked, ['stop', 'start'])
  await view.unmount()
})

test('missing pyserial offers to install it', async () => {
  const missing: Snapshot = { ...base, ports: [], portsError: 'pyserial is missing.', needsPyserial: true }
  let installs = 0
  const host = mockHost({
    requests: requests({
      'uart.snapshot': missing,
      'uart.refresh': missing,
      'uart.installPyserial': () => {
        installs++
        return base
      }
    })
  })
  const view = await mount(panel, { host })
  await view.press({ type: 'Button', text: 'Install pyserial' })
  assert.equal(installs, 1)
  assert.equal(view.find({ text: /pyserial is missing/ }), null)
  await view.unmount()
})

test('Chinese when the worker picks it', async () => {
  const zh: Snapshot = { ...base, lang: 'zh' }
  const host = mockHost({ requests: requests({ 'uart.snapshot': zh, 'uart.refresh': zh }) })
  const view = await mount(panel, { host, locale: 'zh-TW' })
  assert.ok(view.find({ text: '分享中' }))
  assert.ok(view.find({ type: 'IconButton', label: '停止分享' }))
  await view.unmount()
})
