const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')
const root = path.resolve(__dirname, '../mail/src/main')
const pageSource = name => fs.readFileSync(path.join(root, 'ets/pages', name + '.ets'), 'utf8')

function method(source, name) {
  const match = new RegExp('  private (?:async )?' + name + '\\(').exec(source)
  assert.ok(match, name)
  let end = source.indexOf('{', match.index) + 1, depth = 1
  while (depth && end < source.length) {
    if (source[end] === '{') depth++
    if (source[end] === '}') depth--
    end++
  }
  assert.equal(depth, 0)
  return source.slice(match.index, end)
}

function subject(page, names, globals = {}) {
  const source = pageSource(page)
  const code = ts.transpileModule('class Subject {\n' + names.map(name => method(source, name)).join('\n') +
    '\n}\nmodule.exports = Subject', { compilerOptions: { target: ts.ScriptTarget.ES2021,
      module: ts.ModuleKind.CommonJS } }).outputText
  const module = { exports: {} }
  new Function('module', ...Object.keys(globals), code)(module, ...Object.values(globals))
  return new module.exports()
}

function gate() {
  let generation = 0
  return { start: () => ++generation, isCurrent: value => value === generation, cancel: () => generation++ }
}

test('analytics differentiates initial failure, stale statistics and successful refresh', async () => {
  let fail = true
  const data = { stats: { totalUsers: 11 }, trend: [{ date: '10-22', users: 1, emails: 2 }] }
  const page = subject('AnalyticsPage', ['refreshData'], {
    i18n: { getTimeZone: () => ({ getID: () => 'Asia/Shanghai' }) },
    AdminService: { getAnalytics: async zone => {
      assert.equal(zone, 'Asia/Shanghai'); if (fail) throw Error('offline'); return data
    } }
  })
  Object.assign(page, { visible: true, authRole: 'admin', requestGate: gate(), hasData: false,
    isLoading: false, loadFailed: false, updatedAt: '' })
  await page.refreshData()
  assert.equal(page.loadFailed, true); assert.equal(page.hasData, false); assert.equal(page.isLoading, false)
  fail = false
  await page.refreshData()
  assert.equal(page.hasData, true); assert.equal(page.loadFailed, false); assert.equal(page.stats.totalUsers, 11)
  const captured = page.updatedAt
  fail = true
  await page.refreshData()
  assert.equal(page.loadFailed, true); assert.equal(page.hasData, true)
  assert.equal(page.stats.totalUsers, 11); assert.equal(page.updatedAt, captured)
})

test('analytics response after session change cannot repopulate previous mailbox statistics', async () => {
  let resolve
  const page = subject('AnalyticsPage', ['refreshData', 'onSessionChanged'], {
    i18n: { getTimeZone: () => ({ getID: () => 'UTC' }) },
    AdminService: { getAnalytics: () => new Promise(done => { resolve = done }) }
  })
  Object.assign(page, { visible: true, authRole: 'admin', requestGate: gate(), hasData: true,
    trendItems: [{ date: 'old' }], updatedAt: 'old' })
  const pending = page.refreshData()
  page.visible = false
  page.onSessionChanged()
  resolve({ stats: { totalUsers: 999 }, trend: [{ date: 'late' }] })
  await pending
  assert.equal(page.hasData, false); assert.equal(page.updatedAt, ''); assert.deepEqual(page.trendItems, [])
})

test('registration-code search and usage filter cover records beyond the first display batch', () => {
  const page = subject('RegistrationCodePage', ['getFilteredCodes'])
  Object.assign(page, { keyword: '', usedFilter: -1,
    codeList: Array.from({ length: 123 }, (_, i) => ({ id: i, code: 'HM-' + i, used: i % 2 === 0 })) })
  assert.equal(page.getFilteredCodes().length, 123)
  page.usedFilter = 0
  assert.equal(page.getFilteredCodes().length, 61)
  page.keyword = ' hm-12 '
  page.usedFilter = -1
  assert.deepEqual(page.getFilteredCodes().map(item => item.id), [12, 120, 121, 122])
  page.usedFilter = 1
  assert.deepEqual(page.getFilteredCodes().map(item => item.id), [12, 120, 122])
  assert.match(pageSource('RegistrationCodePage'), /getFilteredCodes\(\)\.slice\(0, this\.visibleCount\)/)
})

test('administrative write handlers allow only one in-flight operation and release pending on failure', async () => {
  const cases = [
    ['RoleManagementPage', 'saveRole', 'createRole'], ['RoleManagementPage', 'setDefaultRole', 'setDefaultRole'],
    ['RoleManagementPage', 'deleteRole', 'deleteRole'], ['UserManagementPage', 'saveUser', 'updateUser'],
    ['UserManagementPage', 'deleteUser', 'deleteUser'], ['UserManagementPage', 'restoreUser', 'restoreUser'],
    ['UserManagementPage', 'resetSendCount', 'resetSendCount'], ['GlobalMailPage', 'deleteMails', 'deleteMails'],
    ['RegistrationCodePage', 'deleteCode', 'deleteRegistrationCode']
  ]
  for (const [file, name, serviceName] of cases) {
    let calls = 0, resolve
    const page = subject(file, [name], {
      AdminRequestScope: { capture: () => 1, isCurrent: () => true },
      AdminService: { [serviceName]: () => { calls++; return new Promise(done => { resolve = done }) } }
    })
    Object.assign(page, { isSubmitting: false, roleName: 'Test', selectedPermissions: [],
      isEditing: file === 'UserManagementPage', deleteMailIds: [1], selectedMailIds: [1], showToast: () => {} })
    const first = page[name](4)
    await page[name](4)
    assert.equal(calls, 1, file + ':' + name)
    resolve({ success: false, message: 'expected failure' })
    await first
    assert.equal(page.isSubmitting, false, file + ':' + name)
  }
})

test('system-settings load failure cannot submit untouched defaults', async () => {
  let writes = 0
  const page = subject('SystemSettingsPage', ['saveSettings'], {
    AdminRequestScope: { capture: () => 1, isCurrent: () => true },
    SystemSettingsService: { save: async () => { writes++ } }
  })
  Object.assign(page, { isSaving: false, loadReady: false, siteTitle: 'Default title' })
  await page.saveSettings()
  assert.equal(writes, 0)
  const source = pageSource('SystemSettingsPage')
  assert.match(source, /enabled\(this\.loadReady && !this\.isSaving\)/)
  assert.match(source, /requestGate\.isCurrent\(ticket\)/)
})

test('late system-settings loads and saves cannot publish state into a changed instance', async () => {
  const source = fs.readFileSync(path.join(root, 'ets/common/SystemSettingsService.ets'), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2021,
    module: ts.ModuleKind.CommonJS } }).outputText
  let current = 1, finish
  const values = new Map()
  const pending = () => new Promise(done => { finish = done })
  const imports = {
    './HttpClient': { ApiException: class extends Error {}, HttpClient: { get: pending, put: pending } },
    './AdminRequestScope': { AdminRequestScope: { capture: () => current, ensureCurrent: scope => {
      if (scope !== current) throw Error('instance changed')
    } } }, './RequestScope': {}
  }
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'AppStorage', compiled)(name => imports[name], module,
    module.exports, { set: (key, value) => values.set(key, value), setOrCreate: (key, value) => values.set(key, value) })
  const { SystemSettingsService: service, SystemSettings } = module.exports
  const read = service.getSettings()
  current++
  finish({ data: { title: 'Old instance', register: 0, addEmail: 0, manyEmail: 0 } })
  await assert.rejects(read, /instance changed/)
  assert.equal(values.size, 0)
  const write = service.save(new SystemSettings('Old saved title', true, true, true))
  current++
  finish({ code: 200 })
  await assert.rejects(write, /instance changed/)
  assert.equal(values.size, 0)
})

test('home uses native labeled compose action, lazy tabs and editor-safe notification activation', () => {
  const source = pageSource('Index')
  assert.match(source, /Button\(\{ type: ButtonType.Circle, stateEffect: true \}\)/)
  assert.match(source, /accessibilityText\(\$r\('app.string.review_compose'\)\)/)
  assert.doesNotMatch(source, /preloadItems\(/)
  for (const index of [0, 1, 3]) assert.ok(source.includes('isVisible: this.currentTab === ' + index))
  const open = method(source, 'openPushTarget')
  assert.ok(open.indexOf("includes('ComposePage')") < open.indexOf('activateOpenTarget(target)'))
  assert.match(source, /PushService\.disableAll\(\)/)
})

test('navigation and administration resources exist in both shipped languages and files retain BOM', () => {
  const pages = ['Index', 'AnalyticsPage', 'RegistrationCodePage', 'RoleManagementPage', 'UserManagementPage',
    'GlobalMailPage', 'SystemSettingsPage', 'InstanceManagementPage', 'HuaweiAccountManagementPage']
  const keys = new Set()
  for (const name of pages) {
    const source = pageSource(name)
    assert.equal((source.match(/private text\(resource: Resource\)/g) || []).length, 1, name)
    for (const match of source.matchAll(/\$r\('app\.string\.(review_[^']+)'/g)) keys.add(match[1])
    const bytes = fs.readFileSync(path.join(root, 'ets/pages', name + '.ets'))
    assert.equal(bytes.subarray(0, 3).toString('hex'), 'efbbbf', name + ' BOM')
  }
  for (const locale of ['base', 'en_US']) {
    const strings = JSON.parse(fs.readFileSync(path.join(root, 'resources', locale, 'element/string.json'), 'utf8')).string
    for (const name of keys) assert.equal(strings.filter(item => item.name === name).length, 1, locale + ':' + name)
  }
})
