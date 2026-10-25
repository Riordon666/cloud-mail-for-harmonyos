const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const test = require('node:test')
const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')

const REGISTRATIONS = 'cloudmail.push.registrations'
const SUBSCRIPTIONS = 'cloudmail.push.subscriptions.v2'

// Deliberately enforces the real Asset Store limit. This only holds byte arrays
// in memory; no platform Asset API, user credential, network or app data is used.
function harness() {
  const records = new Map()
  const state = { writes: 0, failWriteAt: 0, failReadAlias: '', commitThenThrowAlias: '',
    failReadAfterCommitAlias: '', removeFailure: false }
  const decode = bytes => new TextDecoder().decode(bytes)
  const error = code => Object.assign(new Error('Mock asset failure'), { code })
  function commit(alias, bytes, attributes) {
    assert.ok(bytes instanceof Uint8Array)
    if (bytes.length < 1 || bytes.length > 1024) throw error(401)
    state.writes++
    if (state.writes === state.failWriteAt) throw error(24000001)
    records.set(alias, bytes.slice())
    if (attributes) assert.equal(attributes.get(5), 0, 'new assets must explicitly disable cross-device synchronization')
    if (alias === state.failReadAfterCommitAlias) state.failReadAlias = alias
    if (alias === state.commitThenThrowAlias) throw error(24000001)
  }
  const asset = {
    Tag: { ALIAS: 1, SECRET: 2, RETURN_TYPE: 3, ACCESSIBILITY: 4, SYNC_TYPE: 5 },
    ReturnType: { ALL: 1 }, Accessibility: { DEVICE_FIRST_UNLOCKED: 1 }, SyncType: { NEVER: 0 },
    ErrorCode: { NOT_FOUND: 24000002 },
    updateSync(query, changes) {
      const alias = decode(query.get(1))
      if (!records.has(alias)) throw error(24000002)
      commit(alias, changes.get(2))
    },
    addSync(attributes) {
      const alias = decode(attributes.get(1))
      if (records.has(alias)) throw error(24000003)
      commit(alias, attributes.get(2), attributes)
    },
    querySync(query) {
      const alias = decode(query.get(1))
      if (alias === state.failReadAlias) throw error(24000004)
      if (!records.has(alias)) throw error(24000002)
      return [new Map([[2, records.get(alias).slice()]])]
    },
    removeSync(query) {
      if (state.removeFailure) throw error(24000001)
      records.delete(decode(query.get(1)))
    }
  }
  function restart() {
    const modules = {}
    const imports = { '@kit.AssetStoreKit': { asset }, '@kit.BasicServicesKit': {}, '@kit.ArkTS': { util: {
      generateRandomUUID: () => crypto.randomUUID(),
      TextEncoder: class { encodeInto(text) { return new TextEncoder().encode(text) } },
      TextDecoder: { create: () => ({ decodeToString: decode }) }
    } } }
    function load(name) {
      if (modules[name]) return modules[name]
      const source = fs.readFileSync(path.join(__dirname, '../mail/src/main/ets/common/', name + '.ets'), 'utf8')
      const compiled = ts.transpileModule(source, { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021
      } }).outputText
      const mod = { exports: {} }
      new Function('require', 'module', 'exports', compiled)(id => {
        if (id === './PushModels') return load('PushModels')
        if (imports[id]) return imports[id]
        throw Error('Unexpected import ' + id)
      }, mod, mod.exports)
      return modules[name] = mod.exports
    }
    return load('PushCredentialStore').PushCredentialStore
  }
  return { store: restart(), restart, records, state,
    seed: (alias, value) => records.set(alias, new TextEncoder().encode(JSON.stringify(value))) }
}

function subscriptions(count = 10) {
  return Array.from({ length: count }, (_, i) => ({ owner: 'huawei-owner-12345678901234567890',
    profileId: '12345678-1234-1234-1234-' + String(i).padStart(12, '0'), instanceId: 'third-party-' + i,
    mailboxOwner: 'owner' + i + '@example.com', showPreview: i % 2 === 0, cloudPollConsent: true,
    lastSync: 1792900000000, lastStatusCheck: 1792900000000, status: 'on',
    cloud: { state: 'ACTIVE', mode: 'poll', lastSuccessAt: 1792900000000, checkedAt: 1792900000000 } }))
}

function registrations(count = 10) {
  return subscriptions(count).map(item => ({ deviceId: '12345678-1234-1234-1234-123456789abc',
    appProfileId: item.profileId, unregisterToken: 'x'.repeat(43), expiresAt: 1792900000000 }))
}

function consentOnly(rows) {
  return rows.map(item => ({ owner: item.owner, profileId: item.profileId, instanceId: item.instanceId,
    mailboxOwner: item.mailboxOwner, showPreview: item.showPreview, cloudPollConsent: item.cloudPollConsent }))
}

test('ten mailbox consents and revocation credentials survive restart within 1024 bytes per asset', () => {
  const h = harness()
  h.store.writeSubscriptions(subscriptions())
  h.store.write(registrations())
  const reopened = h.restart()
  assert.deepEqual(consentOnly(reopened.readSubscriptions()), consentOnly(subscriptions()))
  assert.deepEqual(reopened.read(), registrations())
  assert.ok([...h.records.values()].every(bytes => bytes.length > 0 && bytes.length <= 1024))
  for (const item of reopened.readSubscriptions()) {
    assert.equal(item.lastSync, 0)
    assert.equal(item.lastStatusCheck, 0)
    assert.equal(item.status, 'syncing')
    assert.equal(item.cloud.checkedAt, 0)
  }
})

test('Unicode crossing a byte-chunk boundary roundtrips without replacement characters', () => {
  const h = harness(), rows = subscriptions()
  rows.forEach((row, i) => { row.owner = '甲'.repeat(37 + i) + '📮' + i; row.mailboxOwner = '用户📬' + i + '@例子.中国' })
  h.store.writeSubscriptions(rows)
  assert.deepEqual(consentOnly(h.restart().readSubscriptions()), consentOnly(rows))
  assert.ok([...h.records.values()].every(bytes => bytes.length <= 1024))
})

test('legacy JSON migrates without reviving consent from an explicitly persisted empty list', () => {
  const h = harness()
  assert.equal(h.store.readSubscriptions(), null)
  h.seed(REGISTRATIONS, registrations(1))
  h.seed(SUBSCRIPTIONS, { subscriptions: subscriptions(1) })
  assert.deepEqual(h.store.read(), registrations(1))
  assert.deepEqual(consentOnly(h.store.readSubscriptions()), consentOnly(subscriptions(1)))
  h.store.write(registrations())
  h.store.writeSubscriptions([])
  assert.deepEqual(h.restart().readSubscriptions(), [])
  assert.deepEqual(h.restart().read(), registrations())
})

for (const kind of ['subscriptions', 'registrations']) {
  const alias = kind === 'subscriptions' ? SUBSCRIPTIONS : REGISTRATIONS
  const write = (store, rows) => kind === 'subscriptions' ? store.writeSubscriptions(rows) : store.write(rows)
  const read = store => kind === 'subscriptions' ? consentOnly(store.readSubscriptions()) : store.read()
  const rows = count => kind === 'subscriptions' ? subscriptions(count) : registrations(count)
  const expected = count => kind === 'subscriptions' ? consentOnly(rows(count)) : rows(count)

  test(kind + ': failure midway through new chunks leaves the old snapshot readable after restart', () => {
    const h = harness()
    write(h.store, rows(1))
    h.state.failWriteAt = h.state.writes + 2
    assert.throws(() => write(h.store, rows(10)))
    assert.deepEqual(read(h.restart()), expected(1))
    h.state.failWriteAt = 0
    write(h.store, rows(10))
    assert.deepEqual(read(h.restart()), expected(10))
  })

  test(kind + ': committed manifest with lost write acknowledgment must retain all new chunks', () => {
    const h = harness()
    write(h.store, rows(1))
    h.state.commitThenThrowAlias = alias
    assert.throws(() => write(h.store, rows(10)))
    h.state.commitThenThrowAlias = ''
    assert.deepEqual(read(h.restart()), expected(10))
  })

  test(kind + ': a manifest readback failure cannot delete a possibly committed generation', () => {
    const h = harness()
    write(h.store, rows(1))
    h.state.failReadAfterCommitAlias = alias
    assert.throws(() => write(h.store, rows(10)))
    h.state.failReadAfterCommitAlias = ''; h.state.failReadAlias = ''
    assert.deepEqual(read(h.restart()), expected(10))
  })

  test(kind + ': garbage-collection failure never invalidates a confirmed new snapshot', () => {
    const h = harness()
    write(h.store, rows(1))
    h.state.removeFailure = true
    write(h.store, rows(10))
    assert.deepEqual(read(h.restart()), expected(10))
  })

  test(kind + ': a missing committed chunk fails closed rather than becoming absent consent', () => {
    const h = harness()
    write(h.store, rows(10))
    const chunk = [...h.records.keys()].find(key => key.startsWith(alias + '.chunk.'))
    assert.ok(chunk, 'large records must have separately stored chunks')
    h.records.delete(chunk)
    assert.throws(() => read(h.restart()))
  })
}
