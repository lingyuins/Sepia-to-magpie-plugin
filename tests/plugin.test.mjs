import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const wasmPath = join(root, 'target', 'wasm32-unknown-unknown', 'release', 'local_gateway.wasm')
const zipPath = join(root, 'local-gateway.zip')

function requireArtifact(path, hint) {
  assert.ok(existsSync(path), `missing ${path}; ${hint}`)
}

function createHost(options = {}) {
  const kv = new Map()
  const sessions = new Map()
  const calls = []
  let tokenCounter = 0
  const host = {
    kv,
    sessions,
    calls,
    options: {
      connectedAt: '2026-12-17T10:00:00Z',
      latencyMs: 17,
      inFlight: 0,
      maxConcurrency: 4,
      ...options,
    },
    failIssue: false,
    failRevoke: false,
    failKvSet: false,
    issue(id) {
      tokenCounter += 1
      const secret = tokenCounter.toString(16).padStart(64, '0')
      const token = `${id}.${secret}`
      sessions.set(id, {
        id,
        token,
        connected_at: host.options.connectedAt,
        latency_ms: host.options.latencyMs,
        in_flight: host.options.inFlight,
        max_concurrency: host.options.maxConcurrency,
      })
      return token
    },
    handle(capability, payload) {
      calls.push({ capability, payload })
      if (capability === 'kv.get') {
        return { ok: true, result: { value: kv.has(payload.key) ? kv.get(payload.key) : null } }
      }
      if (capability === 'kv.set') {
        if (host.failKvSet) return { ok: false, error: 'kv store unavailable' }
        kv.set(payload.key, payload.value)
        return { ok: true, result: {} }
      }
      if (capability === 'session.issue') {
        if (host.failIssue) return { ok: false, error: 'session issue unavailable' }
        return { ok: true, result: { token: host.issue(payload.id) } }
      }
      if (capability === 'session.revoke') {
        if (host.failRevoke) return { ok: false, error: 'session revoke unavailable' }
        sessions.delete(payload.id)
        return { ok: true, result: {} }
      }
      if (capability === 'session.list') {
        return {
          ok: true,
          result: {
            sessions: [...sessions.values()].map((session) => ({
              id: session.id,
              connected_at: session.connected_at,
              latency_ms: session.latency_ms,
              in_flight: session.in_flight,
              max_concurrency: session.max_concurrency,
            })),
          },
        }
      }
      return { ok: false, error: `unknown capability ${capability}` }
    },
  }
  return host
}

function loadPlugin(host) {
  requireArtifact(wasmPath, 'run cargo build --target wasm32-unknown-unknown --release')
  let instance
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const encoder = new TextEncoder()
  const module = new WebAssembly.Module(readFileSync(wasmPath))
  const imports = {
    env: {
      host_call(ptr, len) {
        const requestBytes = new Uint8Array(instance.exports.memory.buffer, ptr, len).slice()
        const request = JSON.parse(decoder.decode(requestBytes))
        const response = host.handle(request.capability, request.payload ?? {})
        const responseBytes = encoder.encode(JSON.stringify(response))
        const outPtr = instance.exports.alloc(responseBytes.length) >>> 0
        new Uint8Array(instance.exports.memory.buffer, outPtr, responseBytes.length).set(responseBytes)
        return (BigInt(outPtr) << 32n) | BigInt(responseBytes.length)
      },
    },
  }
  instance = new WebAssembly.Instance(module, imports)

  function invoke(event, payload = {}, config = {}) {
    const input = encoder.encode(JSON.stringify({ event, payload, config }))
    const ptr = instance.exports.alloc(input.length) >>> 0
    new Uint8Array(instance.exports.memory.buffer, ptr, input.length).set(input)
    const packed = instance.exports.handle(ptr, input.length)
    const outPtr = Number((packed >> 32n) & 0xffffffffn) >>> 0
    const outLen = Number(packed & 0xffffffffn) >>> 0
    const output = new Uint8Array(instance.exports.memory.buffer, outPtr, outLen).slice()
    return JSON.parse(decoder.decode(output))
  }

  const rpc = (path, body = {}, options = {}) =>
    invoke(
      'http.rpc',
      {
        path,
        body,
        origin: options.origin ?? 'https://sepia.example',
      },
      options.config ?? {},
    )

  return { invoke, rpc }
}

function readStoredZip(buffer) {
  const entries = []
  let offset = 0
  while (offset + 4 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(buffer.readUInt16LE(offset + 8), 0, 'package entries must be stored')
    const size = buffer.readUInt32LE(offset + 18)
    const nameLen = buffer.readUInt16LE(offset + 26)
    const extraLen = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString('utf8')
    const dataStart = offset + 30 + nameLen + extraLen
    entries.push({ name, data: buffer.subarray(dataStart, dataStart + size) })
    offset = dataStart + size
  }
  return entries
}

test('installable package matches the tested module and current page', () => {
  requireArtifact(zipPath, 'run node package.mjs')
  const entries = readStoredZip(readFileSync(zipPath))
  const assets = new Map(entries.map(entry => [entry.name, entry.data]))
  const manifest = JSON.parse(assets.get('manifest.json'))
  assert.deepEqual(assets.get('plugin.wasm'), readFileSync(wasmPath))
  assert.deepEqual(assets.get('ui/' + manifest.ui.entry), readFileSync(join(root,'ui',manifest.ui.entry)))
})

test('RPC node lifecycle, provider session handoff and failure paths', () => {
  const host = createHost()
  const plugin = loadPlugin(host)
  const id = '0123456789abcdef'.repeat(2)

  // list: empty metadata plus connection details derived from host payload.origin.
  let list = plugin.rpc('list', {})
  assert.deepEqual(list.nodes, [])
  assert.equal(list.origin, 'https://sepia.example')
  assert.equal(list.url_prefix, '')
  assert.equal(list.connect_path, '/plugins/local-gateway/connect')
  assert.equal(list.connect_url, 'wss://sepia.example/plugins/local-gateway/connect')
  assert.equal(list.protocol, 'sepia-session-v1')

  // Optional deployment prefix and ws mapping for a local http origin.
  list = plugin.rpc('list', {}, { origin: 'https://sepia.example/', config: { url_prefix: '/gw/' } })
  assert.equal(list.url_prefix, '/gw')
  assert.equal(list.connect_path, '/gw/plugins/local-gateway/connect')
  assert.equal(list.connect_url, 'wss://sepia.example/gw/plugins/local-gateway/connect')
  list = plugin.rpc('list', {}, { origin: 'http://127.0.0.1:8787', config: {} })
  assert.equal(list.connect_url, 'ws://127.0.0.1:8787/plugins/local-gateway/connect')
  list = plugin.rpc('list', {}, { origin: '', config: {} })
  assert.equal(list.connect_url, '')

  // RPC path and create validation never reach session.issue.
  assert.ok(plugin.rpc('nope', {}).error)
  const invalidCreates = [
    { name: 'No id' },
    { id, name: '   ' },
    { id: 'a'.repeat(31), name: 'Short' },
    { id: 'A'.repeat(32), name: 'Upper' },
    { id: 'g'.repeat(32), name: 'Non hex' },
    { id: 'a'.repeat(33), name: 'Long' },
  ]
  for (const body of invalidCreates) assert.ok(plugin.rpc('create', body).error)
  assert.equal(host.calls.filter((call) => call.capability === 'session.issue').length, 0)
  assert.equal(host.kv.has('nodes.v1'), false)

  // create returns only the one-time token and stores metadata without secrets.
  const created = plugin.rpc('create', { id, name: '  Home Magpie  ' })
  assert.deepEqual(Object.keys(created), ['token'])
  assert.match(created.token, new RegExp(`^${id}\\.[0-9a-f]{64}$`))
  assert.deepEqual(JSON.parse(host.kv.get('nodes.v1')), [{ id, name: 'Home Magpie' }])
  assert.equal(host.kv.size, 1)
  assert.ok(!host.kv.get('nodes.v1').includes(created.token))
  assert.ok(!host.kv.get('nodes.v1').includes(created.token.split('.')[1]))

  const firstToken = created.token

  // list merges kv metadata with live session state from session.list.
  list = plugin.rpc('list', {})
  assert.deepEqual(list.nodes, [
    {
      id,
      name: 'Home Magpie',
      online: true,
      connected_at: '2026-12-17T10:00:00Z',
      latency_ms: 17,
      in_flight: 0,
      max_concurrency: 4,
    },
  ])

  // Null latency stays null, and metadata survives a fresh plugin instance.
  host.sessions.get(id).latency_ms = null
  host.sessions.get(id).in_flight = 2
  const secondPlugin = loadPlugin(host)
  list = secondPlugin.rpc('list', {})
  assert.equal(list.nodes[0].latency_ms, null)
  assert.equal(list.nodes[0].in_flight, 2)
  host.sessions.get(id).latency_ms = 17
  host.sessions.get(id).in_flight = 0

  // Duplicate IDs are rejected before requesting another credential.
  const issuesBeforeDuplicate = host.calls.filter((call) => call.capability === 'session.issue').length
  assert.match(plugin.rpc('create', { id, name: 'Duplicate' }).error, /exists/)
  assert.equal(host.calls.filter((call) => call.capability === 'session.issue').length, issuesBeforeDuplicate)

  // rename updates only kv metadata.
  assert.match(plugin.rpc('rename', { id: 'f'.repeat(32), name: 'Missing' }).error, /not found/)
  assert.match(plugin.rpc('rename', { id, name: '' }).error, /name required/)
  assert.deepEqual(plugin.rpc('rename', { id, name: 'Renamed' }), { id, name: 'Renamed' })
  list = plugin.rpc('list', {})
  assert.equal(list.nodes[0].name, 'Renamed')
  assert.deepEqual(JSON.parse(host.kv.get('nodes.v1')), [{ id, name: 'Renamed' }])

  // rotate replaces the host credential and invalidates the old connection.
  assert.match(plugin.rpc('rotate', { id: 'f'.repeat(32) }).error, /not found/)
  const rotated = plugin.rpc('rotate', { id })
  assert.deepEqual(Object.keys(rotated), ['token'])
  assert.notEqual(rotated.token, firstToken)
  assert.match(rotated.token, new RegExp(`^${id}\\.[0-9a-f]{64}$`))
  assert.ok(![...host.sessions.values()].some((session) => session.token === firstToken))
  assert.equal(plugin.rpc('list', {}).nodes.length, 1)

  // provider hooks validate the node id (provider secret) and return only {session}.
  const providerCallsStart = host.calls.length
  assert.deepEqual(plugin.invoke('provider.models', { secret: id }), { session: id })
  assert.deepEqual(plugin.invoke('provider.fetch', { secret: id }), { session: id })
  const providerCalls = host.calls.slice(providerCallsStart)
  assert.ok(providerCalls.every((call) => call.capability === 'kv.get'))

  for (const secret of [undefined, '', 'f'.repeat(32), 'A'.repeat(32), 'a'.repeat(31)]) {
    const models = plugin.invoke('provider.models', secret === undefined ? {} : { secret })
    const fetch = plugin.invoke('provider.fetch', secret === undefined ? {} : { secret })
    assert.equal(typeof models.error, 'string')
    assert.equal(typeof fetch.error, 'string')
    assert.ok(!JSON.stringify(models).includes('session'))
    assert.ok(!JSON.stringify(fetch).includes('session'))
    if (secret) {
      assert.ok(!models.error.includes(secret))
      assert.ok(!fetch.error.includes(secret))
    }
  }

  // A failed revoke must not delete metadata.
  host.failRevoke = true
  assert.match(plugin.rpc('delete', { id }).error, /revoke/)
  assert.equal(host.sessions.has(id), true)
  assert.deepEqual(JSON.parse(host.kv.get('nodes.v1')), [{ id, name: 'Renamed' }])
  host.failRevoke = false

  // delete revokes the session and removes metadata.
  assert.deepEqual(plugin.rpc('delete', { id }), { ok: true, id })
  assert.equal(host.sessions.has(id), false)
  assert.deepEqual(JSON.parse(host.kv.get('nodes.v1')), [])
  assert.deepEqual(plugin.rpc('list', {}).nodes, [])
  assert.match(plugin.rpc('delete', { id }).error, /not found/)

  // session.issue failure leaves metadata untouched.
  host.failIssue = true
  const failedId = 'a'.repeat(32)
  assert.match(plugin.rpc('create', { id: failedId, name: 'No issue' }).error, /issue/)
  assert.equal(host.kv.get('nodes.v1'), '[]')
  host.failIssue = false

  // kv.set failure after issue rolls the credential back.
  host.failKvSet = true
  const rollbackId = 'b'.repeat(32)
  const revokesBefore = host.calls.filter((call) => call.capability === 'session.revoke').length
  assert.match(plugin.rpc('create', { id: rollbackId, name: 'Rollback' }).error, /kv\.set/)
  assert.equal(host.sessions.has(rollbackId), false)
  assert.equal(host.calls.filter((call) => call.capability === 'session.revoke').length, revokesBefore + 1)
  host.failKvSet = false
})

test('node metadata has a bounded count to keep kv reads and writes manageable', () => {
  const host = createHost()
  const plugin = loadPlugin(host)
  const nodes = []
  for (let index = 0; index < 64; index += 1) {
    nodes.push({ id: index.toString(16).padStart(32, '0'), name: `Node ${index}` })
  }
  host.kv.set('nodes.v1', JSON.stringify(nodes))
  const result = plugin.rpc('create', { id: 'f'.repeat(32), name: 'Over limit' })
  assert.match(result.error, /limit/)
  assert.equal(host.calls.filter((call) => call.capability === 'session.issue').length, 0)
  assert.equal(JSON.parse(host.kv.get('nodes.v1')).length, 64)
})

test('a provisioned node stays offline until the connector authenticates', () => {
  const host = createHost()
  const plugin = loadPlugin(host)
  const id = '9'.repeat(32)
  const { token } = plugin.rpc('create', { id, name: '离线工作站' })
  host.sessions.clear()
  const list = plugin.rpc('list')
  assert.equal(list.nodes[0].online, false)
  assert.equal(list.nodes[0].latency_ms, null)
  assert.equal(list.nodes[0].name, '离线工作站')
  assert.ok(!JSON.stringify(list).includes(token))
})
