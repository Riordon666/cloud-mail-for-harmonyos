const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')

function harness(name = 'SecureTokenStore') {
  const records = new Map()
  const state = { updateError: 0, addError: 0, removeError: 0, queryError: 0, ignoreWrite: false, ignoreRemove: false, adds: 0 }
  const err = code => Object.assign(new Error('Asset failure'), { code })
  const decode = bytes => new TextDecoder().decode(bytes)
  const asset = { Tag: { ALIAS: 1, SECRET: 2, RETURN_TYPE: 3, ACCESSIBILITY: 4, SYNC_TYPE: 5 }, ReturnType: { ALL: 1 },
    Accessibility: { DEVICE_FIRST_UNLOCKED: 1 }, SyncType: { NEVER: 0 }, ErrorCode: { NOT_FOUND: 24000002 },
    updateSync(query, update) {
      if (state.updateError) throw err(state.updateError)
      const alias = decode(query.get(1))
      if (!records.has(alias)) throw err(24000002)
      if (!state.ignoreWrite) records.set(alias, update.get(2))
    },
    addSync(attributes) {
      state.adds++
      if (state.addError) throw err(state.addError)
      if (!state.ignoreWrite) records.set(decode(attributes.get(1)), attributes.get(2))
    },
    querySync(query) {
      if (state.queryError) throw err(state.queryError)
      const value = records.get(decode(query.get(1)))
      if (!value) throw err(24000002)
      return [new Map([[2, value]])]
    },
    removeSync(query) {
      if (state.removeError) throw err(state.removeError)
      if (!state.ignoreRemove) records.delete(decode(query.get(1)))
    }
  }
  const source = fs.readFileSync(path.join(__dirname, '../mail/src/main/ets/common/', name + '.ets'), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021
  } }).outputText
  const imports = { '@kit.AssetStoreKit': { asset }, '@kit.BasicServicesKit': {}, '@kit.ArkTS': { util: {
    TextEncoder: class { encodeInto(value) { return new TextEncoder().encode(value) } },
    TextDecoder: { create: () => ({ decodeToString: decode }) }
  } } }
  const module = { exports: {} }
  new Function('require', 'module', 'exports', compiled)(id => imports[id], module, module.exports)
  return { store: module.exports[name], records, state }
}

test('new secure tokens are added only on NOT_FOUND and successful writes are read back', () => {
  const h = harness(); h.store.saveInstanceToken('one', 'a'); h.store.saveInstanceToken('one', 'b')
  assert.equal(h.state.adds, 1)
  assert.equal(h.store.getInstanceToken('one'), 'b')
  h.store.savePlatformToken('p'); assert.equal(h.store.getPlatformToken(), 'p')
})

test('permission or service failures never fall back to adding a duplicate credential', () => {
  for (const code of [201, 24000001, 24000004]) {
    const h = harness(); h.store.savePlatformToken('old'); h.state.updateError = code
    assert.throws(() => h.store.savePlatformToken('new'), { code })
    assert.equal(h.state.adds, 1)
    assert.equal(h.store.getPlatformToken(), 'old')
  }
})

test('an add failure propagates instead of allowing identity commit', () => {
  const h = harness(); h.state.addError = 24000001
  assert.throws(() => h.store.saveInstanceToken('one', 'new'), { code: 24000001 })
})

test('a lying or incomplete asset write fails verification', () => {
  const h = harness(); h.store.savePlatformToken('old'); h.state.ignoreWrite = true
  assert.throws(() => h.store.savePlatformToken('new'), /verified/)
})

test('asset removal failures are never silently reported as successful logout', () => {
  const h = harness(); h.store.savePlatformToken('old'); h.state.removeError = 24000001
  assert.throws(() => h.store.removePlatformToken(), { code: 24000001 })
  h.state.removeError = 0; h.state.ignoreRemove = true
  assert.throws(() => h.store.removePlatformToken(), /verified/)
})

test('missing credentials are idempotent, but locked or unavailable stores are not an empty session', () => {
  const h = harness(); assert.equal(h.store.getPlatformToken(), ''); h.store.removePlatformToken()
  h.state.queryError = 24000004
  assert.throws(() => h.store.getPlatformToken(), { code: 24000004 })
})

test('push device identity is securely verified and storage failures are never treated as a valid marker', () => {
  const h = harness('PushCredentialStore')
  assert.equal(h.store.readDeviceId(), '')
  assert.throws(() => h.store.writeDeviceId(''), /must not be empty/)
  h.store.writeDeviceId('local-device')
  assert.equal(h.store.readDeviceId(), 'local-device')
  h.state.ignoreWrite = true
  assert.throws(() => h.store.writeDeviceId('replacement-device'), /persistence failed/)
  h.state.ignoreWrite = false; h.state.queryError = 24000004
  assert.throws(() => h.store.readDeviceId(), { code: 24000004 })
  h.state.queryError = 0; h.state.updateError = 201
  assert.throws(() => h.store.writeDeviceId('replacement-device'), { code: 201 })
  assert.equal(h.state.adds, 1)
})
