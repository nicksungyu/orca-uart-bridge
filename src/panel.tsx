// The UART Bridge panel: every shared COM port with its console and workstations, start / stop, and
// a form to add or change one. No build step: Orca strips the types and compiles the JSX on load.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  update,
  type PanelContext
} from 'orca'
import { resolveLang, STRINGS, type Strings } from './i18n'
import { agentPrompt, BAUDS, bridgeKind, DEFAULT_BAUD, KIND_TONE, linkFor } from './logic'
import type { BridgeConfig, BridgeForm, HostStatus, Snapshot } from './protocol'

const snap = atom<Snapshot | null>(null)
/** The form while adding (id null) or changing a bridge; null when closed. */
const form = atom<BridgeForm | null>(null)
/** The port picker shows "Other port" with a text field. */
const otherPort = atom(false)
const formError = atom('')
const saving = atom(false)
/** A bridge whose delete was pressed once: the second press removes it. */
const confirmRemove = atom<string | null>(null)
const requestError = atom('')
const installing = atom(false)

const LONG = { timeoutMs: 60_000 }
const OTHER = '__other__'

/** The worker's choice once a snapshot is in (it knows the `language` setting); Orca's language before. */
const lang = () => read(snap)?.lang ?? resolveLang('auto', env.locale)
const text = (): Strings => STRINGS[lang()]

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

function ask(name: 'uart.start' | 'uart.stop' | 'uart.console' | 'uart.remove', id: string): void {
  set(requestError, '')
  plugin
    .request(name, { id }, LONG)
    .then((s) => set(snap, s))
    .catch((e) => set(requestError, message(e)))
}

function retryHost(id: string, host: string): void {
  set(requestError, '')
  plugin
    .request('uart.retryHost', { id, host }, LONG)
    .then((s) => set(snap, s))
    .catch((e) => set(requestError, message(e)))
}

function refresh(): void {
  plugin
    .request('uart.refresh', null, LONG)
    .then((s) => set(snap, s))
    .catch((e) => set(requestError, message(e)))
}

async function installPyserial(): Promise<void> {
  set(installing, true)
  set(requestError, '')
  try {
    set(snap, await plugin.request('uart.installPyserial', null, { timeoutMs: 120_000 }))
  } catch (e) {
    set(requestError, message(e))
  } finally {
    set(installing, false)
  }
}

function openForm(b: BridgeConfig | null): void {
  set(formError, '')
  set(confirmRemove, null)
  const ports = read(snap)?.ports ?? []
  if (b) {
    set(otherPort, !ports.some((p) => p.device === b.port))
    set(form, { ...b, baud: String(b.baud) })
  } else {
    const taken = new Set((read(snap)?.bridges ?? []).map((x) => x.port))
    const first = ports.find((p) => !taken.has(p.device))
    set(otherPort, false)
    set(form, {
      id: null,
      port: first?.device ?? '',
      baud: String(DEFAULT_BAUD),
      hex: false,
      backspace: 'bs',
      autoResize: true,
      consoleLog: true,
      hosts: []
    })
  }
}

async function save(): Promise<void> {
  const f = read(form)
  if (!f || read(saving)) return
  set(saving, true)
  set(formError, '')
  try {
    set(snap, await plugin.request('uart.save', f, LONG))
    set(form, null)
  } catch (e) {
    set(formError, message(e))
  } finally {
    set(saving, false)
  }
}

function remove(id: string): void {
  if (read(confirmRemove) !== id) {
    set(confirmRemove, id)
    return
  }
  set(confirmRemove, null)
  ask('uart.remove', id)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('uart.changed', (s) => set(snap, s)))
  plugin
    .request('uart.snapshot', { locale: env.locale })
    .then((s) => {
      set(snap, s)
      refresh()
    })
    .catch((e) => set(requestError, message(e)))
}

const edit = <K extends keyof BridgeForm>(key: K) => (value: BridgeForm[K]) =>
  update(form, (f) => (f ? { ...f, [key]: value } : f))

function FormCard() {
  const f = read(form)
  const s = read(snap)
  if (!f || !s) return null
  const m = text()
  const err = read(formError)
  const taken = new Set(s.bridges.filter((b) => b.id !== f.id).map((b) => b.port))
  const ports = s.ports ?? []
  const other = read(otherPort) || (!ports.length && s.ports !== null)
  const portOptions = [
    ...ports.map((p) => ({
      value: p.device,
      label: `${p.device}${p.desc ? ` (${p.desc})` : ''}${taken.has(p.device) ? `, ${m.inUse}` : ''}`,
      disabled: taken.has(p.device)
    })),
    { value: OTHER, label: m.otherPort }
  ]
  const bauds = BAUDS.includes(Number(f.baud)) || !f.baud ? BAUDS : [...BAUDS, Number(f.baud)].sort((a, b) => a - b)
  const running = Boolean(f.id && s.runs[f.id]?.running)
  return (
    <Card title={f.id ? m.editTitle(f.port) : m.addBridge}>
      <Stack gap="sm">
        <Row gap="xs" align="end">
          <Box grow>
            <Select
              label={m.port}
              placeholder={m.portPlaceholder}
              value={other ? OTHER : f.port}
              options={portOptions}
              onChange={(v) => {
                set(otherPort, v === OTHER)
                if (v !== OTHER) edit('port')(v)
              }}
            />
          </Box>
          <IconButton icon="refresh" label={m.refresh} variant="ghost" onPress={refresh} />
        </Row>
        {other ? (
          <Input
            label={m.otherPort}
            placeholder={m.otherPortPlaceholder}
            value={f.port}
            onChange={edit('port')}
            onSubmit={() => void save()}
          />
        ) : null}
        <Select
          label={m.speed}
          value={f.baud}
          options={bauds.map((b) => ({ value: String(b), label: String(b) }))}
          onChange={edit('baud')}
        />
        <Stack gap="xs">
          <Text size="sm" weight="medium">
            {m.workstations}
          </Text>
          {s.hosts.length ? (
            <>
              <Text size="xs" muted>
                {m.workstationsHelp}
              </Text>
              {s.hosts.map((h) => (
                <Checkbox
                  key={h.name}
                  label={h.name}
                  description={h.connected ? undefined : m.hostOffline}
                  checked={f.hosts.includes(h.name)}
                  onChange={(on) => edit('hosts')(on ? [...f.hosts, h.name] : f.hosts.filter((x) => x !== h.name))}
                />
              ))}
            </>
          ) : (
            <Text size="xs" muted>
              {s.hostsError ?? m.noHosts}
            </Text>
          )}
        </Stack>
        <Collapsible title={m.advanced}>
          <Stack gap="sm">
            <Switch label={m.hex} checked={f.hex} onChange={edit('hex')} />
            <Select
              label={m.backspace}
              value={f.backspace}
              options={[
                { value: 'bs', label: m.bs },
                { value: 'del', label: m.del }
              ]}
              onChange={(v) => edit('backspace')(v === 'del' ? 'del' : 'bs')}
            />
            <Switch label={m.autoResize} checked={f.autoResize} onChange={edit('autoResize')} />
            <Switch label={m.consoleLog} checked={f.consoleLog} onChange={edit('consoleLog')} />
          </Stack>
        </Collapsible>
        {running ? (
          <Text size="xs" muted>
            {m.restartNote}
          </Text>
        ) : null}
        {err ? <Callout tone="danger">{err}</Callout> : null}
        <Row gap="xs">
          <Button tone="accent" variant="solid" icon="check" disabled={read(saving)} onPress={() => void save()}>
            {read(saving) ? m.saving : m.save}
          </Button>
          <Button variant="ghost" onPress={() => set(form, null)}>
            {m.cancel}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

const HOST_TONE: Record<HostStatus, 'success' | 'accent' | 'danger'> = {
  connected: 'success',
  connecting: 'accent',
  error: 'danger'
}

/** Where the port goes: this PC's console, then each workstation's virtual port and its state. */
function Route({ b, s }: { b: BridgeConfig; s: Snapshot }) {
  const m = text()
  const run = s.runs[b.id]
  const link = linkFor(b.port, b.id)
  return (
    <Box background="muted" radius="sm" padding="sm" gap="xs">
      <Row justify="between" align="center" gap="sm">
        <Text size="xs" muted>
          {m.thisPc}
        </Text>
        <Text size="xs">{m.consoleTerminal}</Text>
      </Row>
      {b.hosts.length ? (
        b.hosts.map((h) => {
          const hr = run?.running ? run.hosts[h] : undefined
          return (
            <Stack key={h} gap="none">
              <Row justify="between" align="center" gap="sm">
                <Text size="xs" muted truncate>
                  {h}
                </Text>
                <Row gap="xs" align="center">
                  <Code>{link}</Code>
                  {hr ? (
                    <Text size="xs" weight="medium" tone={HOST_TONE[hr.status]}>
                      {m.hostStatus[hr.status]}
                    </Text>
                  ) : null}
                  {hr?.status === 'error' ? (
                    <IconButton icon="refresh" label={m.retry} size="xs" variant="ghost" onPress={() => retryHost(b.id, h)} />
                  ) : null}
                </Row>
              </Row>
              {hr?.status === 'error' && hr.error ? (
                <Text size="xs" tone="danger">
                  {hr.error}
                </Text>
              ) : null}
            </Stack>
          )
        })
      ) : (
        <Text size="xs" muted>
          {m.onlyThisPc}
        </Text>
      )}
    </Box>
  )
}

function BridgeCard({ b, s }: { b: BridgeConfig; s: Snapshot }) {
  const m = text()
  const run = s.runs[b.id]
  const kind = bridgeKind(b, run)
  const tone = KIND_TONE[kind]
  const running = Boolean(run?.running)
  const busy = Boolean(run?.busy)
  const confirming = read(confirmRemove) === b.id
  const options = [b.hex ? 'HEX' : '', b.backspace === 'del' ? 'DEL' : ''].filter(Boolean).join(', ')
  return (
    <Box border={tone === 'neutral' ? true : tone} radius="md" padding="md" gap="sm" background="card">
      <Row justify="between" align="center" gap="sm">
        <Text size="md" weight="semibold" truncate>
          {b.port}
        </Text>
        <Badge tone={tone}>{m.kind[kind]}</Badge>
      </Row>
      <Text size="sm" muted>
        {options ? `${m.bps(b.baud)}, ${options}` : m.bps(b.baud)}
      </Text>
      <Route b={b} s={s} />
      {run?.error && !running ? <Callout tone="danger">{run.error}</Callout> : null}
      <Row justify="end" align="center" gap="xs">
        {confirming ? (
          <>
            <Button size="sm" variant="ghost" onPress={() => set(confirmRemove, null)}>
              {m.cancel}
            </Button>
            <Button size="sm" tone="danger" variant="solid" icon="delete" onPress={() => remove(b.id)}>
              {m.confirmRemove}
            </Button>
          </>
        ) : (
          <>
            {running ? (
              <IconButton icon="stop" label={m.stop} variant="ghost" disabled={busy} onPress={() => ask('uart.stop', b.id)} />
            ) : (
              <IconButton
                icon="play"
                label={m.start}
                variant="ghost"
                tone="accent"
                disabled={busy}
                onPress={() => ask('uart.start', b.id)}
              />
            )}
            <IconButton icon="terminal" label={m.console} variant="ghost" disabled={!running} onPress={() => ask('uart.console', b.id)} />
            <IconButton icon="edit" label={m.edit} variant="ghost" onPress={() => openForm(b)} />
            <IconButton icon="delete" label={m.remove} variant="ghost" disabled={busy} onPress={() => remove(b.id)} />
          </>
        )}
      </Row>
    </Box>
  )
}

export default function Panel() {
  const s = read(snap)
  const err = read(requestError)
  const m = text()
  if (!s) {
    return (
      <Stack gap="md">
        <Heading>UART Bridge</Heading>
        {err ? <Callout tone="danger">{err}</Callout> : <Spinner label={m.loading} />}
      </Stack>
    )
  }
  const formOpen = read(form) !== null
  const shared = s.bridges.filter((b) => b.hosts.length)
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>UART Bridge</Heading>
        {s.bridges.length && !formOpen ? (
          <IconButton icon="add" label={m.addBridge} variant="ghost" onPress={() => openForm(null)} />
        ) : null}
      </Row>
      {err ? <Callout tone="danger">{err}</Callout> : null}
      {s.configError ? <Callout tone="danger">{s.configError}</Callout> : null}
      {s.portsError ? (
        <Callout tone="warning">
          <Stack gap="xs">
            <Text size="sm">{s.portsError}</Text>
            {s.needsPyserial ? (
              <Row>
                <Button size="sm" icon="download" disabled={read(installing)} onPress={() => void installPyserial()}>
                  {m.installPyserial}
                </Button>
              </Row>
            ) : null}
          </Stack>
        </Callout>
      ) : null}
      {s.bridges.length ? (
        s.bridges.map((b) => <BridgeCard key={b.id} b={b} s={s} />)
      ) : formOpen ? null : (
        <EmptyState icon="plug" title={m.emptyTitle} description={m.emptyText}>
          <Button icon="add" tone="accent" variant="solid" onPress={() => openForm(null)}>
            {m.addBridge}
          </Button>
        </EmptyState>
      )}
      <FormCard />
      <Stack gap="xs">
        {shared.length ? (
          <Collapsible title={m.help}>
            <Stack gap="xs">
              <Text size="xs" muted>
                {m.helpText}
              </Text>
              <Code block>{shared.map((b) => `picocom -b ${b.baud} ${linkFor(b.port, b.id)}`).join('\n')}</Code>
              <Text size="xs" muted>
                {m.agentHelp}
              </Text>
              <CodeView code={agentPrompt(linkFor(shared[0].port, shared[0].id), shared[0].baud)} wrap />
            </Stack>
          </Collapsible>
        ) : null}
        <Collapsible title={m.files}>
          <KeyValue
            items={[
              { label: m.settingsFile, value: s.configPath, code: true },
              { label: m.logs, value: s.configPath.replace(/config\.json$/, 'logs'), code: true },
              { label: m.python, value: s.python ?? '—', code: true }
            ]}
          />
        </Collapsible>
      </Stack>
    </Stack>
  )
}
