// `orca plugin test .` runs this in Node.
import { assert, test } from 'orca/testing'
import { resolveLang } from './i18n'
import { bridgeKind, checkForm, chooseWorkspace, linkFor, newId, psQuote, safeName, summarize, viewBridge } from './logic'
import type { BridgeConfig, BridgeForm, BridgeRun } from './protocol'

const bridge = (over: Partial<BridgeConfig> = {}): BridgeConfig => ({
  id: '1',
  port: 'COM45',
  baud: 921600,
  hex: false,
  backspace: 'bs',
  autoResize: true,
  consoleLog: true,
  hosts: ['devbox'],
  ...over
})
const run = (over: Partial<BridgeRun> = {}): BridgeRun => ({ running: true, busy: null, error: null, hosts: {}, ...over })
const form = (over: Partial<BridgeForm> = {}): BridgeForm => ({ ...bridge(), id: null, baud: '115200', ...over })

test('virtual port names follow the COM number', () => {
  assert.equal(linkFor('COM45', '1'), '~/dev/ttyUART45')
  assert.equal(linkFor('CNCA0', '2'), '~/dev/ttyUART0')
  assert.equal(linkFor('rfc2217://box:4000', '3'), '~/dev/ttyUART4000')
  assert.equal(linkFor('weird', '7'), '~/dev/ttyUARTx7')
})

test('bridge kinds', () => {
  assert.equal(bridgeKind(bridge(), undefined), 'stopped')
  assert.equal(bridgeKind(bridge(), run({ running: false, error: 'boom' })), 'error')
  assert.equal(bridgeKind(bridge(), run({ busy: 'start', running: false })), 'starting')
  assert.equal(bridgeKind(bridge(), run({ hosts: { devbox: { status: 'connected', error: null } } })), 'sharing')
  assert.equal(bridgeKind(bridge(), run({ hosts: { devbox: { status: 'error', error: 'x' } } })), 'partial')
  assert.equal(bridgeKind(bridge({ hosts: [] }), run()), 'sharing')
})

test('config entries get defaults', () => {
  const b = viewBridge({ id: 3, port: 'COM7', hosts: ['a', 'a', ''] })
  assert.deepEqual(b, { id: '3', port: 'COM7', baud: 115200, hex: false, backspace: 'bs', autoResize: true, consoleLog: true, hosts: ['a'] })
  assert.equal(newId([{ id: '1' }, { id: '4' }]), '5')
  assert.equal(newId([]), '1')
})

test('form checks', () => {
  const ok = checkForm(form({ port: 'com9' }), [], 'en')
  assert.ok('value' in ok && ok.value.port === 'COM9' && ok.value.baud === 115200)
  assert.ok('value' in checkForm(form({ port: 'CNCA0' }), [], 'en'))
  assert.ok('value' in checkForm(form({ port: 'rfc2217://box:4000' }), [], 'en'))
  assert.deepEqual(checkForm(form({ port: '' }), [], 'en'), { error: 'Choose a COM port' })
  assert.deepEqual(checkForm(form({ port: '' }), [], 'zh'), { error: '請選擇 COM port' })
  assert.ok('error' in checkForm(form({ port: 'COM 9' }), [], 'en'))
  assert.ok('error' in checkForm(form({ baud: 'fast' }), [], 'en'))
  assert.ok('error' in checkForm(form({ port: 'COM45' }), [bridge()], 'en'))
})

test('status bar: count of shared ports, worst state wins', () => {
  assert.deepEqual(summarize([], {}, 'en').text, 'UART')
  assert.equal(summarize([bridge()], { 1: run({ hosts: { devbox: { status: 'connected', error: null } } }) }, 'en').text, 'UART 1')
  assert.equal(summarize([bridge()], { 1: run({ hosts: { devbox: { status: 'connected', error: null } } }) }, 'en').tone, 'success')
  assert.equal(summarize([bridge()], { 1: run({ hosts: {} }) }, 'en').tone, 'warning')
  assert.equal(summarize([bridge()], { 1: run({ running: false, error: 'x' }) }, 'en').tone, 'danger')
  assert.match(summarize([bridge()], {}, 'zh').tooltip, /COM45：|COM45: 已停止/)
})

test('helpers', () => {
  assert.equal(psQuote("C:\\it's here\\py.exe"), "'C:\\it''s here\\py.exe'")
  assert.equal(safeName('192.0.2.1'), '192-0-2-1')
  assert.equal(safeName('!!'), 'host')
  assert.equal(resolveLang('auto', 'zh-TW'), 'zh')
  assert.equal(resolveLang('en', 'zh-TW'), 'en')
  assert.equal(resolveLang('auto', 'de-DE'), 'en')
})

test('console workspace: setting by name or path, else latest activity', () => {
  const list = [
    { id: 'r1::C:\\src\\app', name: 'main', path: 'C:\\src\\app', lastActivityAt: 5 },
    { id: 'r2::C:/src/tools', name: 'Tools', path: 'C:/src/tools', lastActivityAt: 9 },
    { id: 'r3::C:/src/other', name: 'main', path: 'C:/src/other', lastActivityAt: 7 }
  ]
  assert.equal(chooseWorkspace(list, '')?.name, 'Tools')
  assert.equal(chooseWorkspace(list, ' tools ')?.id, 'r2::C:/src/tools')
  assert.equal(chooseWorkspace(list, 'main')?.id, 'r3::C:/src/other')
  assert.equal(chooseWorkspace(list, 'c:/src/app/')?.id, 'r1::C:\\src\\app')
  assert.equal(chooseWorkspace(list, 'r1::C:\\src\\app')?.name, 'main')
  assert.equal(chooseWorkspace(list, 'nope'), null)
  assert.equal(chooseWorkspace([], ''), null)
})
