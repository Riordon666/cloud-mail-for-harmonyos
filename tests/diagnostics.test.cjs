const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')
const root = path.resolve(__dirname, '../mail/src/main/ets')

function compile(source) {
  return ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS
  } }).outputText
}

function runtime(handler = async () => ({ responseCode: 200, header: {}, result: '{"code":200}' }), api26 = false) {
  const modules = new Map()
  const calls = []
  let destroyed = 0
  const mocks = {
    '@kit.BasicServicesKit': { deviceInfo: { apiAvailable: () => api26 } },
    '@kit.NetworkKit': { http: {
      RequestMethod: { GET: 'GET', POST: 'POST', PUT: 'PUT', DELETE: 'DELETE' }, HttpDataType: { STRING: 'string' },
      HttpProtocol: { HTTP1_1: 0 },
      createHttp: () => ({ request: async (url, options) => { calls.push([url, options]); return handler() },
        destroy: () => { destroyed++ } })
    } },
    './SessionService': { SessionService: {
      getActiveInstanceId: () => 'private-instance', getApiBaseUrl: () => 'https://private.test/api',
      getToken: () => 'secret-session-token', clearSession() {}
    } }
  }
  function load(name) {
    if (modules.has(name)) return modules.get(name)
    const mod = { exports: {} }
    modules.set(name, mod.exports)
    new Function('require', 'module', 'exports', 'AppStorage', compile(fs.readFileSync(
      path.join(root, 'common', name + '.ets'), 'utf8')))(id => mocks[id] || load(id.slice(2)), mod, mod.exports,
      { get: key => ({ authEmail: 'private@domain.test', sessionRevision: 1 })[key] })
    return mod.exports
  }
  return { load, calls, get destroyed() { return destroyed } }
}

test('diagnostics use stable codes and bounded, newest-first memory-only records', () => {
  const { DiagnosticStore: store, DiagnosticStage: stage } = runtime().load('DiagnosticStore')
  assert.equal(store.report(), '')
  for (let i = 1; i <= 60; i++) store.record(stage.API, i)
  assert.equal(store.count(), 50)
  const report = store.report()
  assert.ok(report.indexOf('CM-API-60') < report.indexOf('CM-API-59'))
  assert.doesNotMatch(report, /CM-API-10\b/)
  assert.match(report, /CM-API-11\b/)
  assert.equal(store.code(stage.API, NaN), 'CM-API-UNKNOWN')
  store.clear()
  assert.equal(store.count(), 0)
  assert.equal(runtime().load('DiagnosticStore').DiagnosticStore.count(), 0)
})

test('SDK detail retains useful reason and redacts secrets, identities and links', () => {
  const { DiagnosticStore: store, DiagnosticStage: stage } = runtime().load('DiagnosticStore')
  const code = store.nativeError(stage.HUAWEI_LOGIN, { code: 1001502003, message: 'Failed to check client_id and profile.' })
  assert.equal(code, 'CM-HUAWEI_LOGIN-1001502003')
  assert.match(store.report(), /Failed to check client_id and profile/)
  for (const raw of [
    'access_token=short-secret', 'password: two word secret', 'authorizationCode: secret-value',
    'Bearer abc123', '{"refreshToken":"short-secret"}', 'openID=private-user',
    'request https://user:pass@private.test/a?code=xyz', 'person+tag@domain.test',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.this_is_a_signature',
    'phone=13800138000', 'token=' + 'x'.repeat(9000), '-----BEGIN PRIVATE KEY-----\nprivate-bytes'
  ]) {
    store.clear()
    store.nativeError(stage.HUAWEI_LOGIN, { code: 1001502003, message: raw })
    assert.doesNotMatch(store.report(), /short-secret|two word secret|secret-value|abc123|private-user|user:pass|private.test|person\+tag|eyJhbGci|13800138000|xxxx|private-bytes/)
  }
})

test('arbitrary server and generic error messages are never collected', () => {
  const r = runtime()
  const { DiagnosticStore: store, DiagnosticStage: stage } = r.load('DiagnosticStore')
  const { ApiException } = r.load('HttpClient')
  const error = new ApiException(403, 'mail subject PRIVATE CONTENT token short', false)
  assert.equal(error.code, 403)
  assert.match(error.message, /\[CM-API-403\]$/)
  store.error(stage.PUSH, new Error('password is private'))
  assert.doesNotMatch(store.report(), /PRIVATE|subject|short|password is private/)
  const count = store.count()
  new ApiException(-2, 'scope cancelled', false)
  assert.equal(store.count(), count, 'normal scope cancellation is not a fault')
})

test('request context excludes host, query and dynamic path identifiers', () => {
  const { DiagnosticStore: store, DiagnosticStage: stage } = runtime().load('DiagnosticStore')
  const id = store.record(stage.API, 403)
  store.request(id, 'external', 'POST', 'https://hidden.test/api/platform/instances/alice/bindings?token=short#private', 403)
  assert.match(store.report(), /external POST api\/platform\/instances\/:redacted\/bindings/)
  assert.doesNotMatch(store.report(), /hidden|alice|token|short|private/)
  assert.match(store.report(), /HTTP: 403/)
})

test('successful HTTP requests do not produce spurious error records', async () => {
  const r = runtime()
  await r.load('HttpClient').HttpClient.get('/email/list')
  await r.load('ExternalHttpClient').ExternalHttpClient.get('https://private.test', '/api/list')
  assert.equal(r.load('DiagnosticStore').DiagnosticStore.count(), 0)
  assert.equal(r.destroyed, 2)
})

test('both HTTP transports preserve SDK code, resource cleanup and retry semantics without logging secrets', async () => {
  for (const external of [false, true]) {
    const r = runtime(async () => { throw { code: 2300028, message: 'timeout Bearer private-secret' } })
    const promise = external ? r.load('ExternalHttpClient').ExternalHttpClient.post('https://private.test', '/login', 'password=private') :
      r.load('HttpClient').HttpClient.get('/email/list?email=secret@x.test')
    await assert.rejects(promise, err => err.code === -1 && err.retryable && /CM-API--1/.test(err.message))
    const report = r.load('DiagnosticStore').DiagnosticStore.report()
    assert.match(report, /SDK: 2300028/)
    assert.doesNotMatch(report, /private|secret|password|Bearer/)
    assert.equal(r.calls.length, external ? 1 : 2)
    assert.equal(r.destroyed, r.calls.length)
  }
})

test('API 26 reconnects timed-out reads once without replaying writes or weakening security', async () => {
  for (const external of [false, true]) {
    let attempts = 0
    const r = runtime(async () => {
      if (++attempts === 1) throw { code: 2300028 }
      return { responseCode: 200, header: {}, result: '{"code":200}' }
    }, true)
    if (external) await r.load('ExternalHttpClient').ExternalHttpClient.get('https://private.test', '/api/list', 'private-token')
    else await r.load('HttpClient').HttpClient.get('/email/list')
    assert.equal(r.calls.length, 2)
    assert.equal(r.calls[0][1].reuseConnections, true)
    assert.equal(r.calls[0][1].inactivityMs, 30000)
    assert.equal(r.calls[1][1].reuseConnections, false)
    assert.equal(r.calls[1][1].usingProtocol, 0)
    assert.equal(r.calls[0][1].header.Authorization, r.calls[1][1].header.Authorization)
    const store = r.load('DiagnosticStore').DiagnosticStore
    assert.equal(store.count(), 1, 'keep the original failure, even if retry recovered')
    assert.equal(store.snapshot()[0].attempt, 1)
    assert.ok(store.snapshot()[0].elapsedMs >= 0)
    assert.match(store.report(), /Outcome: recovered after retry/)
    for (const [,options] of r.calls) {
      assert.equal(options.usingProxy, undefined)
      assert.equal(options.remoteValidation, undefined)
      assert.equal(options.dnsOverHttps, undefined)
      assert.equal(options.addressFamily, undefined)
    }
  }
  for (const method of ['post', 'put', 'delete']) {
    const r = runtime(async () => { throw { code: 2300028 } }, true)
    const client = r.load('ExternalHttpClient').ExternalHttpClient
    await assert.rejects(client[method]('https://private.test', '/operation', '{}'))
    assert.equal(r.calls.length, 1, 'mutations must not be replayed')
  }
})

test('failed retries are linked to their original error without claiming recovery', async () => {
  for (const external of [false, true]) {
    const r = runtime(async () => { throw { code: 2300028 } }, true)
    const call = external ? r.load('ExternalHttpClient').ExternalHttpClient.get('https://private.test', '/api/list') :
      r.load('HttpClient').HttpClient.get('/email/list')
    await assert.rejects(call)
    const entries = r.load('DiagnosticStore').DiagnosticStore.snapshot()
    assert.equal(entries.length, 2)
    assert.equal(entries[0].attempt, 2)
    assert.equal(entries[1].attempt, 1)
    assert.equal(entries[1].retryOutcome, 'retry failed')
    assert.ok(entries.every(entry => entry.elapsedMs >= 0))
    assert.doesNotMatch(r.load('DiagnosticStore').DiagnosticStore.report(), /recovered after retry/)
  }
})

test('retry state remains snapshot-isolated and does not mark a different request recovered', () => {
  const { DiagnosticStore: store, DiagnosticStage: stage, DiagnosticRetryOutcome: outcome } = runtime().load('DiagnosticStore')
  const first = store.record(stage.API, -1)
  store.request(first, 'mail', 'GET', '/api/email/list?token=private', 0, 2300028, 10001.2, 1)
  const second = store.record(stage.API, -1)
  store.request(second, 'mail', 'GET', '/api/email/list', 0, 2300028, NaN, Infinity)
  store.retryResult(first, outcome.PENDING)
  const snapshot = store.snapshot()
  store.retryResult(first, outcome.RECOVERED)
  assert.equal(snapshot[1].retryOutcome, outcome.PENDING)
  assert.equal(store.snapshot()[1].retryOutcome, outcome.RECOVERED)
  assert.equal(store.snapshot()[0].retryOutcome, outcome.NONE)
  assert.equal(snapshot[1].elapsedMs, 10001)
  assert.equal(snapshot[0].elapsedMs, -1)
  assert.equal(snapshot[0].attempt, 0)
  assert.doesNotMatch(store.report(snapshot), /recovered|token|private|NaN|Infinity/)
})

test('request body uses API 26 body with a legacy fallback and no GET payload', async () => {
  for (const api26 of [false, true]) {
    const r = runtime(undefined, api26)
    await r.load('HttpClient').HttpClient.post('/test', '{"value":1}')
    const options = r.calls[0][1]
    assert.equal(api26 ? options.body : options.extraData, '{"value":1}')
    assert.equal(api26 ? options.extraData : options.body, undefined)
    await r.load('HttpClient').HttpClient.get('/test')
    assert.equal(r.calls[1][1].body, undefined)
    assert.equal(r.calls[1][1].extraData, undefined)
  }
})

test('diagnostics scope describes local time instead of claiming all displayed times are UTC', () => {
  for (const locale of ['base', 'en_US']) {
    const values = JSON.parse(fs.readFileSync(path.join(root, '../resources', locale, 'element/string.json'), 'utf8')).string
    const scope = values.find(item => item.name === 'diagnostics_scope').value
    assert.doesNotMatch(scope, /时间为 UTC|UTC timestamps/)
    assert.match(scope, /本地时区|local timezone/)
  }
})

test('HTTP and business failure codes remain distinct in external diagnostics', async () => {
  const r = runtime(async () => ({ responseCode: 403, header: {},
    result: '{"code":91001,"message":"private mailbox content"}' }))
  await assert.rejects(r.load('ExternalHttpClient').ExternalHttpClient.get('https://private.test', '/api/login'),
    err => err.code === 91001 && !err.retryable)
  const report = r.load('DiagnosticStore').DiagnosticStore.report()
  assert.match(report, /CM-API-91001/)
  assert.match(report, /HTTP: 403/)
  assert.doesNotMatch(report, /private mailbox/)
})

test('Huawei toast and report contain real code; cancellation is silent, update instruction removed', () => {
  const source = fs.readFileSync(path.join(root, 'pages/AuthPage.ets'), 'utf8')
  const enumSource = source.slice(source.indexOf('enum HuaweiLoginErrorCode'), source.indexOf('@Component'))
  const method = source.slice(source.indexOf('private handleHuaweiLoginError('), source.indexOf('private async refreshInstanceDirectory('))
  const { DiagnosticStore, DiagnosticStage } = runtime().load('DiagnosticStore')
  const Page = new Function('DiagnosticStore', 'DiagnosticStage', '$r', 'hilog',
    compile(enumSource + '\nclass Page { ' + method + ' }\nreturn Page'))(DiagnosticStore, DiagnosticStage, key => key, { error() {} })
  const page = new Page()
  const messages = []
  page.showToast = message => messages.push(message)
  page.resourceText = resource => resource
  page.handleHuaweiLoginError({ code: 1001502003, message: 'Invalid client configuration' })
  assert.match(messages[0], /1001502003/)
  assert.equal(page.lastLoginDiagnostic, 'CM-HUAWEI_LOGIN-1001502003')
  assert.match(DiagnosticStore.report(), /Invalid client configuration/)
  page.handleHuaweiLoginError({ code: 1001502012, message: 'cancel' })
  assert.equal(messages.length, 1)
  assert.equal(DiagnosticStore.count(), 1)
  assert.doesNotMatch(method, /请更新应用/)
})

test('diagnostics entry points, route and bilingual resources are wired; no automatic upload or persistence', () => {
  const pages = JSON.parse(fs.readFileSync(path.join(root, '../resources/base/profile/main_pages.json'), 'utf8'))
  assert.deepEqual(pages.src, ['pages/Index'])
  const index = fs.readFileSync(path.join(root, 'pages/Index.ets'), 'utf8')
  assert.match(index, /name === 'DiagnosticsPage'[\s\S]+DiagnosticsPage\(\)/)
  for (const name of ['AuthPage', 'SettingsPage']) {
    const source = fs.readFileSync(path.join(root, 'pages', name + '.ets'), 'utf8')
    assert.match(source, /stack.pushPathByName\('DiagnosticsPage', undefined\)/)
    assert.doesNotMatch(source, /getRouter\(\)/)
  }
  const ui = fs.readFileSync(path.join(root, 'pages/DiagnosticsPage.ets'), 'utf8')
  const sections = fs.readFileSync(path.join(root, 'components/DiagnosticSections.ets'), 'utf8')
  const resources = ['base', 'en_US'].map(locale => JSON.parse(fs.readFileSync(
    path.join(root, '../resources', locale, 'element/string.json'), 'utf8')).string)
  for (const match of (ui + sections).matchAll(/app\.string\.(diagnostics_\w+)/g)) {
    for (const resource of resources) assert.equal(resource.filter(item => item.name === match[1]).length, 1)
  }
  const store = fs.readFileSync(path.join(root, 'common/DiagnosticStore.ets'), 'utf8')
  assert.doesNotMatch(store + ui, /createHttp|writeFile|preferences|setInterval|upload\(/)
  assert.match(ui, /createData\(pasteboard.MIMETYPE_TEXT_PLAIN, this.report\)/)
})

test('environment reads installed build and public signing identity, without unique device or user identifiers', () => {
  const mod = { exports: {} }
  const source = fs.readFileSync(path.join(root, 'common/DiagnosticEnvironment.ets'), 'utf8')
  new Function('require', 'module', 'exports', compile(source))(id => {
    if (id === './DateTimeUtils') return runtime().load('DateTimeUtils')
    if (id === '@kit.BasicServicesKit') return { deviceInfo: {
      osFullName: 'HarmonyOS-7-test', sdkApiVersion: 99, deviceType: 'phone', productModel: 'TEST-MODEL',
      serial: 'PRIVATE-SERIAL', udid: 'PRIVATE-UDID', deviceName: 'PRIVATE-NAME'
    } }
    assert.equal(id, '@kit.AbilityKit')
    return { bundleManager: { BundleFlag: { GET_BUNDLE_INFO_DEFAULT: 0, GET_BUNDLE_INFO_WITH_SIGNATURE_INFO: 1,
      GET_BUNDLE_INFO_WITH_HAP_MODULE: 2, GET_BUNDLE_INFO_WITH_METADATA: 4 },
    getBundleInfoForSelfSync: flags => flags === 0 ? { name: 'xyz.riordon.cloudmail', versionName: '1.2.3', versionCode: 1020003 } :
      { signatureInfo: { appIdentifier: '123456', fingerprint: 'PUBLIC-SIGNATURE' },
        hapModulesInfo: [{ metadata: [{ name: 'client_id', value: '123456' }, { name: 'other', value: 'PRIVATE-OTHER' }] }] }
    } }
  }, mod, mod.exports)
  const report = mod.exports.DiagnosticEnvironment.report()
  assert.match(report, /Version: 1.2.3 \(1020003\)/)
  assert.match(report, /API: 99/)
  assert.match(report, /App identifier: 123456/)
  assert.match(report, /Signing SHA256: PUBLIC-SIGNATURE/)
  assert.match(report, /Client ID: 123456/)
  assert.doesNotMatch(report, /PRIVATE-/)
})

test('report remains usable when environment APIs fail', () => {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', compile(fs.readFileSync(path.join(root,
    'common/DiagnosticEnvironment.ets'), 'utf8')))(id => {
    if (id === './DateTimeUtils') return runtime().load('DateTimeUtils')
    if (id === '@kit.BasicServicesKit') return { deviceInfo: { get osFullName() { throw Error('private') } } }
    return { bundleManager: { BundleFlag: {}, getBundleInfoForSelfSync() { throw Error('private') } } }
  }, mod, mod.exports)
  assert.match(mod.exports.DiagnosticEnvironment.report(), /App: unavailable/)
  assert.match(mod.exports.DiagnosticEnvironment.report(), /System: unavailable/)
  assert.doesNotMatch(mod.exports.DiagnosticEnvironment.report(), /private/)
})

test('copy action exports only the previewed snapshot and handles clipboard failure', async () => {
  const source = fs.readFileSync(path.join(root, 'pages/DiagnosticsPage.ets'), 'utf8')
  const logic = source.slice(source.indexOf('struct DiagnosticsPage'), source.indexOf('  build()'))
    .replace('struct DiagnosticsPage', 'class DiagnosticsPage')
    .replace(/@State\s+/g, '').replace(/@StorageLink\('[^']+'\)\s+/g, '') + '}\nreturn DiagnosticsPage'
  const diagnostic = runtime().load('DiagnosticStore')
  let fail = false
  const copied = []
  const Page = new Function('pasteboard', 'DiagnosticStore', 'DiagnosticStage', 'DiagnosticEnvironment', 'DiagnosticEnvironmentSnapshot', 'Scroller', '$r', compile(logic))({
    MIMETYPE_TEXT_PLAIN: 'text/plain', createData: (_type, text) => text,
    getSystemPasteboard: () => ({ setData: async text => { if (fail) throw { code: 12900001 }; copied.push(text) } })
  }, diagnostic.DiagnosticStore, diagnostic.DiagnosticStage,
  { capture: () => ({ captured: 'test time' }), report: () => 'environment' }, class {}, class {}, id => ({ id }))
  const page = new Page()
  const feedback = []
  let toastFails = false
  page.getUIContext = () => ({ getHostContext: () => ({ resourceManager: { getStringSync: id => id } }),
    getPromptAction: () => ({ showToast: options => { if (toastFails) throw Error('toast unavailable'); feedback.push(options) } }) })
  page.aboutToAppear()
  const preview = page.report
  diagnostic.DiagnosticStore.record(diagnostic.DiagnosticStage.API, 500)
  await page.copyReport()
  assert.equal(copied[0], preview)
  assert.equal(page.copySucceeded, true)
  assert.match(feedback[0].message, /diagnostics_copied/)
  assert.equal(feedback[0].duration, 3000)
  assert.equal(page.copying, false)
  page.refreshReport()
  assert.equal(page.copySucceeded, false)
  assert.match(page.report, /CM-API-500/)
  fail = true
  await page.copyReport()
  assert.match(page.status, /CM-DIAGNOSTICS-12900001/)
  assert.equal(page.copying, false)
  assert.equal(copied.length, 1)
  assert.equal(page.copySucceeded, false)
  assert.match(feedback[1].message, /12900001/)
  fail = false
  toastFails = true
  await page.copyReport()
  assert.equal(page.copySucceeded, true)
  assert.match(page.status, /diagnostics_copied/)
  assert.equal(copied.length, 2)
  page.clearRecords()
  assert.equal(page.entries.length, 0)
  assert.equal(diagnostic.DiagnosticStore.count(), 0)
  assert.doesNotMatch(page.report, /CM-API-500/)
})

test('structured error snapshots cannot mutate stored records or include later requests', () => {
  const { DiagnosticStore: store, DiagnosticStage: stage } = runtime().load('DiagnosticStore')
  const id = store.record(stage.API, 401)
  const snapshot = store.snapshot()
  const preview = store.report(snapshot)
  store.request(id, 'external', 'GET', '/api/platform/me/bindings', 401)
  store.record(stage.API, 409)
  assert.equal(store.report(snapshot), preview)
  snapshot[0].code = 'tampered'
  assert.doesNotMatch(store.report(), /tampered/)
  assert.match(store.report(), /HTTP: 401/)
  assert.equal(store.count(), 2)
})

test('diagnostics use native navigation, top-aligned sections and one primary copy action', () => {
  const ui = fs.readFileSync(path.join(root, 'pages/DiagnosticsPage.ets'), 'utf8')
  const sections = fs.readFileSync(path.join(root, 'components/DiagnosticSections.ets'), 'utf8')
  assert.match(ui, /HdsNavDestination\(\)/)
  assert.match(ui, /titleMode\(HdsNavDestinationTitleMode.MINI\)/)
  assert.match(ui, /sys.symbol.chevron_backward/)
  assert.doesNotMatch(ui, /getRouter\(\)|onBackPressed|@Entry/, 'use the destination native default back handling')
  assert.match(ui, /align\(Alignment.TopStart\)/)
  assert.match(ui, /Scroll\(this.scroller\)/)
  assert.match(ui, /bindToScrollable\(\[this.scroller\]\)/)
  const scroll = ui.slice(ui.indexOf('Scroll(this.scroller)'), ui.indexOf('this.ReportActions()'))
  assert.match(scroll, /clip\(false\)/, 'scroll content must paint beneath the title material instead of being cut off')
  assert.match(ui, /materialType: hdsMaterial.MaterialType.ADAPTIVE/)
  assert.match(ui, /materialLevel: hdsMaterial.MaterialLevel.ADAPTIVE/)
  assert.match(ui, /scrollEffectType: ScrollEffectType.GRADIENT_BLUR/)
  assert.match(ui, /ignoreLayoutSafeArea\(\[LayoutSafeAreaType.SYSTEM\], \[LayoutSafeAreaEdge.TOP\]\)/)
  assert.doesNotMatch(ui, /Text\(this.report\)|Button\(\$r\('app.string.diagnostics_back'\)/)
  for (const component of ['DiagnosticPrivacyNotice', 'DiagnosticEnvironmentSection', 'DiagnosticErrorItem', 'DiagnosticFieldRow']) {
    assert.match(sections, new RegExp('export struct ' + component))
  }
  assert.doesNotMatch(ui + sections, /backgroundColor\(\$r\('app.color.card'\)\)/)
})

test('1.2.3 release notes and in-app changelog describe diagnostics without claiming a Huawei login fix', () => {
  const settings = fs.readFileSync(path.join(root, 'pages/SettingsPage.ets'), 'utf8')
  const entry = settings.slice(settings.indexOf("new ChangeLogItem('1.2.3'"), settings.indexOf("new ChangeLogItem('1.2.2'"))
  assert.match(entry, /问题诊断/)
  assert.match(entry, /错误码/)
  const notes = fs.readFileSync(path.resolve(__dirname, '../release-assets/RELEASE_NOTES-1.2.3.md'), 'utf8')
  assert.match(notes, /问题诊断/)
  assert.doesNotMatch(entry + notes, /修复华为账号登录|模糊|时区|按钮状态|布局|快照/)
  assert.equal((entry.match(/^\s+'[^']+'/gm) || []).length, 6, 'keep user-facing changes concise')
})

test('diagnostic timestamps use the device timezone with explicit offset, including midnight and DST', () => {
  const { execFileSync } = require('node:child_process')
  const compiled = compile(fs.readFileSync(path.join(root, 'common/DateTimeUtils.ets'), 'utf8'))
  const values = ['2026-10-04T17:38:09.123Z', '2026-01-04T01:02:03Z', '', 'invalid date']
  const script = compiled + '\nprocess.stdout.write(JSON.stringify(' + JSON.stringify(values) +
    '.map(value => exports.DateTimeUtils.formatDiagnosticTime(value))))'
  const cases = [
    ['Asia/Shanghai', '2026-10-05 01:38:09 UTC+08:00', '2026-01-04 09:02:03 UTC+08:00'],
    ['UTC', '2026-10-04 17:38:09 UTC+00:00', '2026-01-04 01:02:03 UTC+00:00'],
    ['America/New_York', '2026-10-04 13:38:09 UTC-04:00', '2026-01-03 20:02:03 UTC-05:00'],
    ['Asia/Kolkata', '2026-10-04 23:08:09 UTC+05:30', '2026-01-04 06:32:03 UTC+05:30']
  ]
  for (const [zone, autumn, winter] of cases) {
    const result = JSON.parse(execFileSync(process.execPath, ['-e', script], {
      env: { ...process.env, TZ: zone }, encoding: 'utf8'
    }))
    assert.deepEqual(result, [autumn, winter, '', ''], zone)
  }
})

test('snapshot, error rows and copied report share local diagnostic time formatting', () => {
  for (const file of ['pages/DiagnosticsPage.ets', 'components/DiagnosticSections.ets',
    'common/DiagnosticEnvironment.ets', 'common/DiagnosticStore.ets']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8')
    assert.match(source, /DateTimeUtils\.formatDiagnosticTime\(/, file)
    assert.doesNotMatch(source, /replace\('Z', ' UTC'\)/, file)
  }
  const { DiagnosticStore: store, DiagnosticStage: stage } = runtime().load('DiagnosticStore')
  store.record(stage.API, 401)
  assert.match(store.snapshot()[0].time, /Z$/, 'store preserves the original UTC instant')
  assert.match(store.report(), /UTC[+-]\d{2}:\d{2}/, 'export specifies the displayed timezone')
})
