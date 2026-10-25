const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')

function runtime(saved = {}, launchWant = null, overrides = {}) {
  const values = new Map([['authEmail', 'owner@example.com']])
  const prefs = new Map(Object.entries(saved))
  const state = { owner: 'owner-a', bearer: 'platform-session', allowed: true, uuid: 0,
    getToken: 0, prompts: 0, binds: [], unbinds: [], posts: [], credentials: [], offline: false,
    uploadGate: null, permissionGate: null, listener: null, disabledGuard: false, preferenceFailure: false,
    bindFailure: false, unbindFailure: false, flushFailure: false, localDeviceId: '',
    deviceMarkerFailure: false, loseUploadResponse: false, instanceId: 'riordon-cloud-mail',
    mailboxToken: 'current-mailbox-session', subscriptions: null, gets: [],
    mailboxes: new Map([['riordon-cloud-mail', { localEmail: 'owner@example.com', token: 'anchor-token' }]]),
    cloudState: 'ACTIVE', cloudFailures: 0, statusFailure: false, subscriptionFailure: false,
    corruptRegistration: false, instanceTokenFailure: '' }
  Object.assign(state, overrides)
  const modules = {}
  class ApiException extends Error { constructor(code) { super('API failure'); this.code = code } }
  const imports = {
    '@kit.AbilityKit': {}, '@kit.BasicServicesKit': {},
    './HttpClient': { ApiException },
    '@kit.ArkData': { preferences: { getPreferencesSync: () => ({
      getSync: (key, fallback) => prefs.has(key) ? prefs.get(key) : fallback,
      putSync: (key, value) => { if (state.preferenceFailure) throw Error('preferences unavailable'); prefs.set(key, value) },
      flushSync() { if (state.flushFailure) throw Error('preferences flush failed') }
    }) } },
    '@kit.ArkTS': { util: { generateRandomUUID: () => 'random-profile-' + ++state.uuid } },
    '@kit.NotificationKit': { notificationManager: {
      requestEnableNotification: async () => { state.prompts++; if (state.permissionGate) await state.permissionGate },
      isNotificationEnabled: async () => state.allowed
    } },
    '@kit.PushKit': { pushCommon: { AppProfileType: { PROFILE_TYPE_APPLICATION_ACCOUNT: 2 } },
      pushService: { on: (_type, _ability, callback) => { state.listener = callback }, off() {},
        getToken: async () => { state.getToken++; return 'device-token' },
        bindAppProfileId: async (type, profile) => {
          if (state.bindFailure) throw Error('bind failed')
          state.binds.push({ type, profile })
        },
        unbindAppProfileId: async profile => {
          if (state.unbindFailure) throw Error('unbind failed')
          state.unbinds.push(profile)
        }
      }
    },
    './Constants': { default: { CONTROL_API_URL: 'https://control.invalid' } },
    './PlatformSessionService': { PlatformSessionService: {
      getToken: () => state.bearer, getHuaweiUserId: () => state.owner
    } },
    './SessionService': { SessionService: {
      getActiveInstanceId: () => state.instanceId, getToken: () => state.mailboxToken,
      getInstanceToken: id => {
        if (state.instanceTokenFailure === id) throw Error('secure store temporarily unavailable')
        return state.mailboxes.get(id)?.token || ''
      },
      switchInstance: id => {
        const mailbox = state.mailboxes.get(id)
        if (!mailbox?.token) return false
        state.instanceId = id; state.mailboxToken = mailbox.token; values.set('authEmail', mailbox.localEmail)
        return true
      }
    } },
    './InstanceRegistry': { InstanceRegistry: { getDefaultInstanceId: () => 'riordon-cloud-mail',
      find: id => state.mailboxes.get(id) || null } },
    './PushCredentialStore': { PushCredentialStore: {
      readDeviceId: () => state.localDeviceId,
      writeDeviceId: deviceId => {
        if (state.deviceMarkerFailure) throw Error('device identity save failed')
        state.localDeviceId = deviceId
      },
      isDisabled: () => state.disabledGuard,
      setDisabled: disabled => { state.disabledGuard = disabled },
      readSubscriptions: () => structuredClone(state.subscriptions),
      writeSubscriptions: rows => {
        if (state.subscriptionFailure) throw Error('secure consent save failed')
        state.subscriptions = structuredClone(rows)
      },
      read: () => structuredClone(state.credentials),
      write: rows => { state.credentials = structuredClone(rows) }
    } },
    './ExternalHttpClient': { ExternalHttpClient: {
      get: async (_base, route, bearer) => {
        state.gets.push({ route, bearer })
        if (state.offline || state.statusFailure) throw Error('status unavailable')
        return { data: { state: state.cloudState, mode: state.instanceId === 'riordon-cloud-mail' ? 'direct' : 'poll',
          checkedAt: Date.now(), lastSuccessAt: 123, nextRetryAt: 456,
          failures: state.cloudFailures, pendingDeliveries: 2 } }
      }, post: async (_base, route, raw, bearer) => {
      const body = JSON.parse(raw)
      state.posts.push({ route, body, bearer })
      if (state.offline) throw Error('offline')
      if (route === '/v1/push/devices') {
        if (state.uploadGate) await state.uploadGate
        if (state.loseUploadResponse) throw Error('registration response lost')
        return { data: { deviceId: body.deviceId, appProfileId: body.appProfileId,
          unregisterToken: state.corruptRegistration ? 'incorrect-proof' : body.unregisterToken,
          expiresAt: Date.now() + 86400000 } }
      }
      return { data: null }
    } } }
  }
  function load(name) {
    if (modules[name]) return modules[name]
    const source = fs.readFileSync(path.join(__dirname, '../mail/src/main/ets/common/', name + '.ets'), 'utf8')
    const compiled = ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021
    } }).outputText
    const mod = { exports: {} }
    new Function('require', 'module', 'exports', 'AppStorage', compiled)(id => {
      if (imports[id]) return imports[id]
      if (id === './PushModels') return load('PushModels')
      if (id === './DiagnosticStore') return load('DiagnosticStore')
      if (id === './DateTimeUtils') return load('DateTimeUtils')
      throw Error('Unexpected import ' + id)
    }, mod, mod.exports, { get: key => values.get(key), set: (key, value) => values.set(key, value),
      setOrCreate: (key, value) => values.set(key, value) })
    modules[name] = mod.exports
    return mod.exports
  }
  const service = load('PushService').PushService
  if (launchWant) service.receiveWant(launchWant)
  service.initialize({}, {})
  return { service, state, prefs, values, ApiException, models: load('PushModels'), flush: () => service.queue }
}

test('startup never requests authorization, token or upload before explicit opt-in', async () => {
  const r = runtime(); await r.flush()
  assert.equal(r.state.prompts, 0)
  assert.equal(r.state.getToken, 0)
  assert.deepEqual(r.state.posts, [])
  await r.service.enable({})
  assert.equal(r.state.prompts, 1)
  assert.equal(r.state.getToken, 1)
  assert.equal(r.values.get('pushStatus'), 'on')
  assert.equal(r.state.posts[0].body.pushToken, 'device-token')
  assert.ok(r.state.credentials[0].unregisterToken)
  assert.ok(!JSON.stringify([...r.prefs]).includes('device-token'))
  assert.ok(!JSON.stringify([...r.prefs]).includes('revocation-only'))
})

test('denied system permission does not claim enabled or get a token', async () => {
  const r = runtime(); await r.flush(); r.state.allowed = false
  await assert.rejects(r.service.enable({}))
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.state.getToken, 0)
  assert.deepEqual(r.state.posts, [])
})

test('logout while authorization dialog is open cannot enroll another account', async () => {
  const r = runtime(); await r.flush()
  let release
  r.state.permissionGate = new Promise(resolve => { release = resolve })
  const enabling = r.service.enable({})
  r.service.disable(); r.state.owner = 'owner-b'; release()
  await assert.rejects(enabling)
  await r.flush()
  assert.equal(r.state.getToken, 0)
})

test('logout during enrollment unbinds and revokes the stale registration', async () => {
  const r = runtime(); await r.flush()
  let release
  r.state.uploadGate = new Promise(resolve => { release = resolve })
  const enabling = r.service.enable({})
  while (!r.state.posts.length) await new Promise(resolve => setImmediate(resolve))
  const profile = r.state.posts[0].body.appProfileId
  r.service.disable(); r.state.owner = ''; r.state.bearer = ''; release()
  await enabling; await r.flush()
  assert.ok(r.state.unbinds.includes(profile))
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.values.get('pushStatus'), 'off')
  assert.equal(r.state.posts.at(-1).route, '/v1/push/devices/revoke')
  assert.deepEqual(r.state.credentials, [])
})

test('offline logout unbinds locally, keeps secure revocation and retries before any enrollment', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  r.state.offline = true; r.service.disable(); r.state.owner = ''; r.state.bearer = ''
  await r.flush(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(r.state.credentials.length, 1)
  assert.ok(r.state.unbinds.length > 0)
  assert.equal(r.values.get('pushStatus'), 'pending_off')
  r.state.offline = false; r.service.refresh(); await r.flush()
  assert.equal(r.state.credentials.length, 0)
  assert.equal(r.state.posts.at(-1).bearer, undefined)
})

test('lost enrollment response followed by offline logout retains the pre-saved proof until anonymous revocation succeeds', async () => {
  const r = runtime(); await r.flush(); r.state.loseUploadResponse = true
  await assert.rejects(r.service.enable({}), /response lost/)
  const enrollment = r.state.posts.find(row => row.route === '/v1/push/devices').body
  assert.equal(r.state.credentials[0].unregisterToken, enrollment.unregisterToken)
  r.state.offline = true; r.service.disableAll(); r.state.owner = ''; r.state.bearer = ''
  await r.flush()
  assert.equal(r.state.credentials.length, 1)
  assert.equal(r.values.get('pushStatus'), 'pending_off')
  r.state.offline = false; r.service.refresh(); await r.flush()
  assert.deepEqual(r.state.credentials, [])
  const revoke = r.state.posts.filter(row => row.route === '/v1/push/devices/revoke').at(-1)
  assert.equal(revoke.body.appProfileId, enrollment.appProfileId)
  assert.equal(revoke.body.unregisterToken, enrollment.unregisterToken)
  assert.equal(revoke.bearer, undefined)
})

test('an invalid registration response cannot overwrite the pre-saved revocation proof', async () => {
  const r = runtime(); await r.flush(); r.state.corruptRegistration = true
  await assert.rejects(r.service.enable({}), /Invalid push registration/)
  const enrollment = r.state.posts.find(row => row.route === '/v1/push/devices').body
  assert.equal(r.state.credentials[0].unregisterToken, enrollment.unregisterToken)
  assert.equal(r.values.get('pushStatus'), 'error')
  r.service.disableAll(); await r.flush()
  assert.deepEqual(r.state.credentials, [])
})

test('disabling despite preferences failure retains a separate secure off guard', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  r.state.preferenceFailure = true; r.state.offline = true
  r.service.disable(); await r.flush()
  assert.equal(r.state.disabledGuard, true)
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.prefs.get('enabled'), true)
  r.state.preferenceFailure = false
  r.service.initialize({}, {}); await r.flush()
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.prefs.get('enabled'), false)
  assert.equal(r.state.prompts, 1)
})

test('token rotation rebinds profile and updates device without requesting permission twice', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  r.state.listener('new-device-token'); await r.flush()
  assert.equal(r.state.posts.at(-1).body.pushToken, 'new-device-token')
  assert.equal(r.state.prompts, 1)
  assert.equal(r.state.binds.length, 2)
})

test('token rotation during enrollment cannot be incorrectly throttled as an already synced token', async () => {
  const r = runtime(); await r.flush()
  let release
  r.state.uploadGate = new Promise(resolve => { release = resolve })
  const enabling = r.service.enable({})
  while (!r.state.posts.length) await new Promise(resolve => setImmediate(resolve))
  r.state.listener('rotated-during-upload')
  release(); await enabling; await r.flush()
  assert.equal(r.state.posts.filter(item => item.route === '/v1/push/devices').length, 2)
  assert.equal(r.state.posts.at(-1).body.pushToken, 'rotated-during-upload')
  assert.equal(r.values.get('pushStatus'), 'on')
})

test('repeated foreground refresh coalesces heartbeat; system revocation stops push', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  r.service.refresh(); r.service.refresh(); await r.flush()
  assert.equal(r.state.posts.length, 1)
  r.state.allowed = false; r.service.refresh(); await r.flush(); await r.flush()
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.state.credentials.length, 0)
})

test('new platform owner cannot inherit notification consent', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  r.state.owner = 'owner-b'; r.service.refresh(); await r.flush(); await r.flush()
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.service.currentProfileId(), '')
})

test('local binding failure does not upload a token and can recover with the existing consent', async () => {
  const r = runtime(); await r.flush(); r.state.bindFailure = true
  await assert.rejects(r.service.enable({}))
  assert.deepEqual(r.state.posts, [])
  assert.equal(r.values.get('pushStatus'), 'error')
  r.state.bindFailure = false; r.service.refresh(); await r.flush()
  assert.equal(r.values.get('pushStatus'), 'on')
})

test('failed local unbinding stays durably pending until a later foreground retry succeeds', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  r.state.unbindFailure = true; r.service.disable(); await r.flush()
  assert.ok(JSON.parse(r.prefs.get('pendingUnbind')).length > 0)
  assert.ok(r.state.posts.some(row => row.route === '/v1/push/devices/revoke'))
  assert.deepEqual(r.state.credentials, [])
  assert.equal(r.state.disabledGuard, true)
  r.state.unbindFailure = false; r.service.refresh(); await r.flush()
  assert.deepEqual(JSON.parse(r.prefs.get('pendingUnbind')), [])
  assert.equal(r.values.get('pushStatus'), 'off')
  assert.deepEqual(r.state.credentials, [])
})

test('cold-start Want survives service initialization without opening or enrolling anything', async () => {
  const r = runtime({}, { parameters: { pushKind: 'new_mail', pushInstanceId: 'anchor',
    pushOwnerEmail: 'owner@example.com', pushProfileId: 'old-profile', pushAccountId: '7', pushEmailId: '8' } })
  await r.flush()
  assert.equal(r.service.takeOpenTarget().emailId, 8)
  assert.equal(r.service.currentProfileId(), '')
  assert.deepEqual(r.state.posts, [])
})

test('interrupted enrollment preserves and retires its profile before startup can report fully off', async () => {
  const saved = { deviceId: 'existing-device', owner: 'owner-a', profileId: 'previous-bound-profile',
    enabled: true, pendingUnbind: '[]' }
  const r = runtime(saved)
  assert.equal(r.values.get('pushStatus'), 'pending_off')
  await r.flush()
  assert.ok(r.state.unbinds.includes(saved.profileId))
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.values.get('pushStatus'), 'off')
  assert.equal(r.prefs.get('profileId'), '')
  assert.deepEqual(r.state.posts, [])

  for (const failure of ['preferenceFailure', 'flushFailure']) {
    const failed = runtime(saved, null, { [failure]: true })
    await failed.flush()
    assert.equal(failed.values.get('pushStatus'), 'error')
    assert.equal(failed.prefs.get('profileId'), saved.profileId)
    assert.equal(failed.service.ready, false)
    failed.service.refresh(); await failed.flush()
    assert.equal(failed.values.get('pushStatus'), 'error')
    failed.state[failure] = false
    failed.service.initialize({}, {}); await failed.flush()
    assert.ok(failed.state.unbinds.includes(saved.profileId))
    assert.equal(failed.values.get('pushStatus'), 'off')
  }

  const pending = runtime(saved, null, { unbindFailure: true })
  await pending.flush(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.values.get('pushStatus'), 'pending_off')
  assert.deepEqual(JSON.parse(pending.prefs.get('pendingUnbind')), [saved.profileId])
  pending.state.unbindFailure = false; pending.service.refresh(); await pending.flush()
  assert.equal(pending.values.get('pushStatus'), 'off')
})

test('lost enrollment response retains only the proven local device identity for safe re-enrollment', async () => {
  const source = runtime(); await source.flush(); source.state.loseUploadResponse = true
  await assert.rejects(source.service.enable({}))
  const uploaded = source.state.posts[0].body
  assert.equal(source.state.localDeviceId, uploaded.deviceId)
  assert.equal(source.state.credentials.length, 1)
  assert.equal(source.state.credentials[0].expiresAt, 0)
  assert.equal(source.state.credentials[0].unregisterToken, uploaded.unregisterToken)

  const recovered = runtime(Object.fromEntries(source.prefs), null,
    { localDeviceId: source.state.localDeviceId, uuid: 100, credentials: source.state.credentials,
      subscriptions: source.state.subscriptions })
  await recovered.flush()
  assert.ok(recovered.state.unbinds.includes(uploaded.appProfileId))
  assert.equal(recovered.prefs.get('deviceId'), uploaded.deviceId)
  await recovered.service.enable({})
  const replacement = recovered.state.posts.find(row => row.route === '/v1/push/devices').body
  assert.equal(replacement.deviceId, uploaded.deviceId)
  assert.notEqual(replacement.appProfileId, uploaded.appProfileId)
  assert.equal(recovered.values.get('pushStatus'), 'on')
})

test('restored preferences without the matching secure device marker cannot retire the source device', async () => {
  const saved = { deviceId: 'source-device', owner: 'owner-a', profileId: 'source-profile',
    enabled: true, pendingUnbind: '[]' }
  for (const marker of ['', 'different-device']) {
    const restored = runtime(saved, null, { localDeviceId: marker, uuid: 100 })
    await restored.flush()
    assert.notEqual(restored.prefs.get('deviceId'), saved.deviceId)
    assert.deepEqual(restored.state.posts, [])
    await restored.service.enable({})
    assert.notEqual(restored.state.posts[0].body.deviceId, saved.deviceId)
    assert.ok(restored.state.posts.every(item => item.route === '/v1/push/devices'))
  }
})

test('device marker persistence failure blocks authorization enrollment before any bind or upload', async () => {
  const r = runtime(); await r.flush(); r.state.deviceMarkerFailure = true
  await assert.rejects(r.service.enable({}), /device identity save failed/)
  await r.flush()
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.state.getToken, 0)
  assert.deepEqual(r.state.binds, [])
  assert.deepEqual(r.state.posts, [])
  assert.equal(r.state.localDeviceId, '')
  r.state.deviceMarkerFailure = false; await r.service.enable({})
  assert.equal(r.values.get('pushStatus'), 'on')
})

test('disabled backups isolate source device IDs while a matching local marker remains stable', async () => {
  const saved = { deviceId: 'source-device', owner: '', profileId: '', enabled: false, pendingUnbind: '[]' }
  for (const marker of ['', 'different-device']) {
    const restored = runtime(saved, null, { localDeviceId: marker, uuid: 100 })
    await restored.flush()
    assert.equal(restored.values.get('pushEnabled'), false)
    assert.notEqual(restored.prefs.get('deviceId'), saved.deviceId)
    assert.deepEqual(restored.state.posts, [])
    assert.deepEqual(restored.state.unbinds, [])
    await restored.service.enable({})
    assert.notEqual(restored.state.posts[0].body.deviceId, saved.deviceId)
    assert.equal(restored.state.localDeviceId, restored.state.posts[0].body.deviceId)
    assert.ok(restored.state.posts.every(item => item.route === '/v1/push/devices'))
  }
  const local = runtime(saved, null, { localDeviceId: saved.deviceId })
  await local.flush()
  assert.equal(local.prefs.get('deviceId'), saved.deviceId)
  await local.service.enable({})
  assert.equal(local.state.posts[0].body.deviceId, saved.deviceId)
  assert.equal(local.values.get('pushStatus'), 'on')
})

test('notification clicks are strictly scoped by profile, instance, mailbox and safe IDs', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  const profile = r.service.currentProfileId()
  const data = { pushKind: 'new_mail', pushInstanceId: 'anchor', pushOwnerEmail: 'owner@example.com',
    pushProfileId: profile, pushAccountId: '5', pushEmailId: '99' }
  r.service.receiveWant({ parameters: data })
  const target = r.service.takeOpenTarget()
  assert.ok(r.models.PushOpenTarget.matches(target, profile, 'anchor', 'owner@example.com'))
  assert.equal(r.models.PushOpenTarget.matches(target, 'other-profile', 'anchor', 'owner@example.com'), false)
  assert.equal(r.models.PushOpenTarget.matches(target, profile, 'thirdparty', 'owner@example.com'), false)
  assert.equal(r.models.PushOpenTarget.matches(target, profile, 'anchor', 'other@example.com'), false)
  assert.equal(r.service.takeOpenTarget(), null)
  for (const invalid of ['bad', '-1', '1.5', 'Infinity', '9007199254740993', true, [], {}]) {
    r.service.receiveWant({ parameters: { ...data, pushEmailId: invalid } })
    assert.equal(r.service.takeOpenTarget(), null)
  }
})

test('preview defaults on only after notification consent and commits changes after server confirmation', async () => {
  const r = runtime(); await r.flush()
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.values.get('pushShowPreview'), true)
  assert.deepEqual(r.state.posts, [])
  await r.service.enable({})
  assert.equal(r.state.posts[0].body.showPreview, true)
  assert.equal(r.state.posts[0].body.instanceId, 'riordon-cloud-mail')
  assert.equal(r.state.posts[0].body.mailboxToken, undefined)
  let release
  r.state.uploadGate = new Promise(resolve => { release = resolve })
  const saving = r.service.setShowPreview(false)
  while (r.state.posts.length < 2) await new Promise(resolve => setImmediate(resolve))
  assert.equal(r.values.get('pushShowPreview'), true)
  release(); await saving
  assert.equal(r.values.get('pushShowPreview'), false)
  assert.equal(r.prefs.get('showPreview'), false)
  const reopened = runtime(Object.fromEntries(r.prefs), null,
    { credentials: r.state.credentials, localDeviceId: r.state.localDeviceId })
  await reopened.flush()
  assert.equal(reopened.values.get('pushShowPreview'), false)
  assert.equal(reopened.state.posts[0].body.showPreview, false)
})

test('failed preview hiding retains the confirmed visible state and can be explicitly retried', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  r.state.offline = true
  await assert.rejects(r.service.setShowPreview(false))
  assert.equal(r.values.get('pushShowPreview'), true)
  assert.equal(r.values.get('pushEnabled'), true)
  assert.equal(r.values.get('pushStatus'), 'error')
  r.state.offline = false; await r.service.setShowPreview(false)
  assert.equal(r.values.get('pushShowPreview'), false)
})

test('ambiguous failure while revealing content pauses the profile instead of implying hidden notifications', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({}); await r.service.setShowPreview(false)
  const profile = r.service.currentProfileId()
  r.state.loseUploadResponse = true
  await assert.rejects(r.service.setShowPreview(true))
  await r.flush()
  assert.equal(r.values.get('pushEnabled'), false)
  assert.ok(r.state.unbinds.includes(profile))
  assert.equal(r.service.currentProfileId(), '')
})

test('preview updates stay attached to the authorized mailbox when another instance is viewed', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  let release
  r.state.uploadGate = new Promise(resolve => { release = resolve })
  const saving = r.service.setShowPreview(false)
  while (r.state.posts.length < 2) await new Promise(resolve => setImmediate(resolve))
  r.state.instanceId = 'another-instance'; r.service.refresh()
  assert.equal(r.values.get('pushEnabled'), false)
  release(); await saving; await r.flush()
  assert.equal(r.values.get('pushShowPreview'), true)
  assert.equal(r.state.posts.some(item => item.route === '/v1/push/devices/revoke'), false)
  assert.equal(r.state.subscriptions[0].showPreview, false)
})

test('cloud polling requires explicit consent for the exact current instance and mailbox', async () => {
  const r = runtime({}, null, { instanceId: 'third-party' }); await r.flush()
  await assert.rejects(r.service.enable({}), /consent/)
  await assert.rejects(r.service.enable({}, true, 'other-instance', 'owner@example.com'), /consent/)
  await assert.rejects(r.service.enable({}, true, 'third-party', 'other@example.com'), /consent/)
  assert.equal(r.state.prompts, 0)
  assert.equal(r.state.getToken, 0)
  assert.deepEqual(r.state.posts, [])
  await r.service.enable({}, true, 'third-party', 'owner@example.com')
  const body = r.state.posts[0].body
  assert.equal(body.instanceId, 'third-party')
  assert.equal(body.cloudPollConsent, true)
  assert.equal(body.mailboxToken, r.state.mailboxToken)
  assert.equal(r.values.get('pushIsPolling'), true)
  assert.ok(!JSON.stringify([...r.prefs]).includes(r.state.mailboxToken))
  await r.service.setShowPreview(false)
  assert.equal(r.state.posts.at(-1).body.showPreview, false)
  assert.equal(r.state.posts.at(-1).body.instanceId, 'third-party')
})

test('an instance change while notification permission is pending invalidates cloud consent without token upload', async () => {
  const r = runtime({}, null, { instanceId: 'third-party' }); await r.flush()
  let release
  r.state.permissionGate = new Promise(resolve => { release = resolve })
  const enabling = r.service.enable({}, true, 'third-party', 'owner@example.com')
  r.state.instanceId = 'another-instance'; release()
  await assert.rejects(enabling)
  assert.deepEqual(r.state.posts, [])
  assert.equal(r.state.getToken, 0)
})

test('view switching preserves consent while a replaced local mailbox retires the old scope', async () => {
  for (const change of ['instance', 'mailbox']) {
    const r = runtime(); await r.flush(); await r.service.enable({}); await r.service.setShowPreview(false)
    const profile = r.service.currentProfileId()
    r.state.offline = true
    if (change === 'instance') r.state.instanceId = 'third-party'
    else r.values.set('authEmail', 'other@example.com')
    r.service.refresh()
    assert.equal(r.values.get('pushEnabled'), false)
    assert.equal(r.values.get('pushShowPreview'), true)
    await r.flush()
    assert.equal(r.state.unbinds.includes(profile), change === 'mailbox')
    r.state.offline = false; r.service.refresh(); await r.flush()
    assert.equal(r.state.credentials.length, change === 'mailbox' ? 0 : 1)
  }
})

test('two mailboxes keep independent profiles and preview preferences; disabling one leaves the other active', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({}); await r.service.setShowPreview(false)
  const anchorProfile = r.service.currentProfileId()
  r.state.mailboxes.set('third-party', { localEmail: 'third@example.com', token: 'third-token' })
  r.state.instanceId = 'third-party'; r.state.mailboxToken = 'third-token'; r.values.set('authEmail', 'third@example.com')
  r.service.refresh(); await r.flush()
  assert.equal(r.values.get('pushEnabled'), false)
  await r.service.enable({}, true, 'third-party', 'third@example.com')
  assert.equal(r.state.credentials.length, 2)
  assert.ok(r.state.posts.filter(row => row.route === '/v1/push/devices').every(row => row.body.multiMailbox === true))
  const thirdProfile = r.service.currentProfileId()
  r.service.disable(); await r.flush()
  assert.ok(r.state.unbinds.includes(thirdProfile))
  assert.equal(r.state.unbinds.includes(anchorProfile), false)
  const target = { openMode: 'inbox', profileId: anchorProfile, instanceId: 'riordon-cloud-mail',
    ownerEmail: 'owner@example.com', accountId: 0, emailId: 8 }
  assert.equal(r.service.activateOpenTarget({ ...target, profileId: 'forged' }), false)
  assert.equal(r.service.activateOpenTarget(target), true)
  assert.equal(r.values.get('pushShowPreview'), false)
  r.service.disableAll(); await r.flush()
  assert.deepEqual(r.state.credentials, [])
})

test('manual retry bypasses heartbeat throttle and surfaces auth-required without endless automatic re-registration', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  const uploads = r.state.posts.length
  r.state.cloudState = 'AUTH_REQUIRED'
  r.service.subscriptions[0].lastStatusCheck = 0
  r.service.refresh(); await r.flush()
  assert.equal(r.values.get('pushStatus'), 'auth_required')
  assert.equal(r.state.posts.length, uploads)
  r.service.refresh(true); await r.flush()
  assert.equal(r.state.posts.length, uploads + 1)
  assert.equal(r.values.get('pushStatus'), 'auth_required')
  r.state.cloudState = 'ACTIVE'; r.state.cloudFailures = 3
  r.service.refresh(true); await r.flush()
  assert.equal(r.values.get('pushStatus'), 'retrying')
  assert.equal(r.values.get('pushFailures'), 3)
  assert.equal(r.values.get('pushPendingDeliveries'), 2)
})

test('a temporarily unreadable inactive mailbox token does not erase consent or block healthy mailbox synchronization', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  const anchorProfile = r.service.currentProfileId()
  r.state.mailboxes.set('third-party', { localEmail: 'third@example.com', token: 'third-token' })
  r.state.instanceId = 'third-party'; r.state.mailboxToken = 'third-token'; r.values.set('authEmail', 'third@example.com')
  await r.service.enable({}, true, 'third-party', 'third@example.com')
  const before = r.state.posts.length
  r.state.instanceTokenFailure = 'riordon-cloud-mail'
  assert.doesNotThrow(() => r.service.refresh(true))
  await r.flush()
  assert.equal(r.state.subscriptions.length, 2)
  assert.equal(r.state.posts.length, before + 1)
  assert.equal(r.values.get('pushStatus'), 'on')
  assert.equal(r.service.activateOpenTarget({ openMode: 'inbox', profileId: anchorProfile,
    instanceId: 'riordon-cloud-mail', ownerEmail: 'owner@example.com', accountId: 0, emailId: 1 }), false)
  r.state.instanceTokenFailure = ''; r.service.refresh(true); await r.flush()
  assert.equal(r.service.subscriptions.find(row => row.profileId === anchorProfile).status, 'on')
})

test('successful enrollment with failed cloud status cannot report a healthy poller', async () => {
  const r = runtime(); await r.flush(); r.state.statusFailure = true
  await assert.rejects(r.service.enable({}))
  assert.equal(r.values.get('pushEnabled'), true)
  assert.equal(r.values.get('pushStatus'), 'error')
  assert.equal(r.values.get('pushCheckedAt'), 0)
  r.state.statusFailure = false; r.service.refresh(true); await r.flush()
  assert.equal(r.values.get('pushStatus'), 'on')
})

test('secure v2 empty consent overrides legacy enabled preferences on restart', async () => {
  const r = runtime({ deviceId: 'device', owner: 'owner-a', profileId: 'legacy-profile',
    enabled: true, instanceId: 'riordon-cloud-mail', mailboxOwner: 'owner@example.com' }, null,
  { subscriptions: [], credentials: [{ deviceId: 'device', appProfileId: 'legacy-profile', unregisterToken: 'revoke-proof' }] })
  await r.flush()
  assert.equal(r.values.get('pushEnabled'), false)
  assert.equal(r.state.posts.some(row => row.route === '/v1/push/devices'), false)
  assert.deepEqual(r.state.credentials, [])
})

test('inbox notification mode accepts no guessed account ID while retaining all scope checks', async () => {
  const r = runtime(); await r.flush(); await r.service.enable({})
  const profile = r.service.currentProfileId()
  const parameters = { pushKind: 'new_mail', pushInstanceId: 'riordon-cloud-mail',
    pushOwnerEmail: 'owner@example.com', pushProfileId: profile, pushAccountId: '0', pushEmailId: '99', pushOpenMode: 'inbox' }
  r.service.receiveWant({ parameters })
  const target = r.service.takeOpenTarget()
  assert.equal(target.openMode, 'inbox')
  assert.ok(r.models.PushOpenTarget.matches(target, profile, 'riordon-cloud-mail', 'owner@example.com'))
  assert.equal(r.models.PushOpenTarget.matches(target, profile, 'other-instance', 'owner@example.com'), false)
  assert.equal(r.models.PushOpenTarget.matches(target, profile, 'riordon-cloud-mail', 'other@example.com'), false)
  for (const mode of ['detail', 'invalid', {}, true]) {
    r.service.receiveWant({ parameters: { ...parameters, pushOpenMode: mode } })
    assert.equal(r.service.takeOpenTarget(), null)
  }
  const index = fs.readFileSync(path.join(__dirname, '../mail/src/main/ets/pages/Index.ets'), 'utf8')
  assert.ok(index.indexOf("target.openMode === 'inbox'") < index.indexOf('const stub: MailItem'))
})
