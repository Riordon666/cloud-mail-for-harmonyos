const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')
const root = path.resolve(__dirname, '../mail/src/main')
const source = fs.readFileSync(path.join(root, 'ets/pages/HuaweiAccountManagementPage.ets'), 'utf8')

function method(name) {
  const match = new RegExp('  (?:private )?(?:async )?' + name + '\\(').exec(source)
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

const deferred = () => {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
const flush = () => new Promise(done => setImmediate(done))
const account = id => ({ platformUserId: id, bindings: [] })
const result = (ids = [1], total = ids.length) => ({ list: ids.map(account), total })

// Only page methods execute. Both services are in-memory fixtures: no network,
// credentials, platform module, or real legacy import is loaded by these tests.
function harness(options = {}) {
  const state = { reads: [], imports: 0, toasts: [] }
  const service = {
    loadAdminBindings: async (keyword, page, size) => {
      state.reads.push({ keyword, page, size })
      return options.read ? options.read(keyword, page, size) : result()
    },
    importAnchorHuaweiAccounts: async () => {
      state.imports++
      return options.sync ? options.sync() : {}
    }
  }
  const names = ['aboutToAppear', 'aboutToDisappear', 'onAccessChanged', 'isActiveOwner',
    'refresh', 'syncLegacyAccounts', 'loadMore', 'submitSearch', 'mergeAccounts', 'containsAccount',
    'retainExistingExpandedKeys', 'getAccountKey']
  const output = ts.transpileModule('class Subject {\n' + names.map(method).join('\n') +
    '\n}\nmodule.exports=Subject', { compilerOptions: { target: ts.ScriptTarget.ES2021,
      module: ts.ModuleKind.CommonJS } }).outputText
  const mod = { exports: {} }
  new Function('module', 'InstanceService', '$r', output)(mod, service, key => key)
  const page = new mod.exports()
  Object.assign(page, { pageActive: false, platformRole: 'SUPER_ADMIN', huaweiUserId: 'fixture-owner',
    sessionRevision: 1, inputKeyword: '', appliedKeyword: '', accounts: [], total: 0, page: 1,
    pageSize: 20, loading: false, loadError: false, syncing: false, syncError: false,
    expandedAccountKeys: [], requestSequence: 0, syncSequence: 0, text: value => value,
    showToast: message => state.toasts.push(message) })
  return { page, state }
}

test('entering Huawei account administration reads the list without an automatic legacy import', async () => {
  const { page, state } = harness()
  page.aboutToAppear()
  await flush()
  assert.deepEqual(state.reads, [{ keyword: '', page: 1, size: 20 }])
  assert.equal(state.imports, 0)
  assert.deepEqual(page.accounts, [account(1)])
  assert.equal(page.loading, false)
})

test('explicit legacy sync has independent state, retains the visible list and coalesces repeat taps', async () => {
  const gate = deferred()
  const { page, state } = harness({ sync: () => gate.promise })
  page.pageActive = true; page.accounts = [account(9)]; page.total = 1
  const first = page.syncLegacyAccounts()
  await page.syncLegacyAccounts()
  assert.equal(state.imports, 1)
  assert.equal(page.syncing, true)
  assert.equal(page.loading, false)
  assert.deepEqual(page.accounts, [account(9)])
  assert.equal(state.reads.length, 0)
  gate.resolve({})
  await first; await flush()
  assert.equal(page.syncing, false)
  assert.equal(page.syncError, false)
  assert.equal(state.reads.length, 1)
  assert.deepEqual(state.toasts, ['app.string.huawei_legacy_sync_complete'])
})

test('failed explicit sync preserves the list, exposes retry and retries only after another action', async () => {
  let fail = true
  const { page, state } = harness({ sync: async () => { if (fail) throw Error('fixture failure') } })
  page.pageActive = true; page.accounts = [account(9)]; page.total = 1
  await page.syncLegacyAccounts()
  assert.equal(page.syncing, false)
  assert.equal(page.syncError, true)
  assert.deepEqual(page.accounts, [account(9)])
  assert.equal(state.reads.length, 0)
  assert.equal(state.imports, 1)
  fail = false
  await page.syncLegacyAccounts(); await flush()
  assert.equal(state.imports, 2)
  assert.equal(state.reads.length, 1)
  assert.equal(page.syncError, false)
})

for (const fails of [false, true]) {
  test('leaving ignores a late initial list ' + (fails ? 'failure' : 'success'), async () => {
    const gate = deferred()
    const { page, state } = harness({ read: () => gate.promise })
    page.pageActive = true
    const pending = page.refresh()
    page.aboutToDisappear()
    if (fails) gate.reject(Error('fixture late error'))
    else gate.resolve(result([9]))
    await pending
    assert.deepEqual(page.accounts, [])
    assert.equal(page.loadError, false)
    assert.deepEqual(state.toasts, [])
    assert.equal(state.imports, 0)
  })

  test('leaving during legacy sync prevents follow-up GET and late ' + (fails ? 'error' : 'success') + ' toast', async () => {
    const gate = deferred()
    const { page, state } = harness({ sync: () => gate.promise })
    page.pageActive = true; page.accounts = [account(1)]
    const pending = page.syncLegacyAccounts()
    page.aboutToDisappear()
    if (fails) gate.reject(Error('fixture late error'))
    else gate.resolve({})
    await pending; await flush()
    assert.equal(state.reads.length, 0)
    assert.deepEqual(state.toasts, [])
    assert.deepEqual(page.accounts, [account(1)])
    assert.equal(page.syncError, false)
  })
}

test('a previous visit sync completion cannot finish or refresh a newer explicit sync', async () => {
  const firstGate = deferred(), secondGate = deferred()
  let operations = 0
  const { page, state } = harness({ sync: () => ++operations === 1 ? firstGate.promise : secondGate.promise })
  page.pageActive = true
  const first = page.syncLegacyAccounts()
  page.aboutToDisappear(); page.aboutToAppear(); await flush()
  const second = page.syncLegacyAccounts()
  firstGate.resolve({}); await first; await flush()
  assert.equal(page.syncing, true)
  assert.equal(state.reads.length, 1)
  assert.deepEqual(state.toasts, [])
  secondGate.resolve({}); await second; await flush()
  assert.equal(page.syncing, false)
  assert.equal(state.reads.length, 2)
  assert.deepEqual(state.toasts, ['app.string.huawei_legacy_sync_complete'])
})

test('leaving during pagination cannot append old records or advance the page', async () => {
  const gate = deferred()
  const { page, state } = harness({ read: () => gate.promise })
  page.pageActive = true; page.accounts = [account(1)]; page.total = 2
  const pending = page.loadMore()
  page.aboutToDisappear()
  gate.resolve(result([2], 2)); await pending
  assert.deepEqual(page.accounts, [account(1)])
  assert.equal(page.page, 1)
  assert.deepEqual(state.toasts, [])
})

for (const [property, next] of [['huaweiUserId', 'different-fixture-owner'], ['sessionRevision', 2], ['platformRole', 'MEMBER']]) {
  test('access change cancels old sync and clears records: ' + property, async () => {
    const gate = deferred()
    const { page, state } = harness({ sync: () => gate.promise, read: async () => result([]) })
    page.pageActive = true; page.accounts = [account(9)]; page.total = 1
    const pending = page.syncLegacyAccounts()
    page[property] = next; page.onAccessChanged(); await flush()
    const readsAfterAccessChange = state.reads.length
    gate.resolve({}); await pending; await flush()
    assert.deepEqual(page.accounts, [])
    assert.equal(page.total, 0)
    assert.equal(page.syncing, false)
    assert.equal(state.reads.length, readsAfterAccessChange)
    assert.equal(readsAfterAccessChange, property === 'platformRole' ? 0 : 1)
    assert.deepEqual(state.toasts, [])
    assert.equal(state.imports, 1)
  })
}

test('list searching remains available during an explicit legacy sync', async () => {
  const gate = deferred()
  const { page, state } = harness({ sync: () => gate.promise })
  page.pageActive = true
  const pending = page.syncLegacyAccounts()
  page.inputKeyword = 'fixture search'; page.submitSearch(); await flush()
  assert.equal(page.syncing, true)
  assert.deepEqual(state.reads, [{ keyword: 'fixture search', page: 1, size: 20 }])
  gate.resolve({}); await pending; await flush()
  assert.equal(state.reads[1].keyword, 'fixture search')
})

test('non-administrators cannot read, paginate or explicitly import', async () => {
  const { page, state } = harness()
  page.pageActive = true; page.platformRole = 'MEMBER'; page.total = 2
  await page.refresh(); await page.loadMore(); await page.syncLegacyAccounts()
  assert.equal(state.reads.length, 0)
  assert.equal(state.imports, 0)
})

test('manual sync labels, retry wiring and lifecycle guards are present without a BOM regression', () => {
  assert.doesNotMatch(method('aboutToAppear'), /syncLegacyAccounts|importAnchorHuaweiAccounts/)
  assert.doesNotMatch(method('refresh'), /importAnchorHuaweiAccounts/)
  assert.match(source, /enabled\(!this\.syncing\)/)
  assert.match(source, /if \(!this\.syncing && this\.syncError\)/)
  assert.equal((source.match(/onClick\(\(\) => \{ this\.syncLegacyAccounts\(\) \}\)/g) || []).length, 2)
  for (const key of ['platformRole', 'platformHuaweiUserId', 'sessionRevision']) {
    assert.ok(source.includes("@StorageLink('" + key + "') @Watch('onAccessChanged')"))
  }
  assert.doesNotMatch(method('aboutToDisappear'), /this\.(?:loading|syncing|accounts|loadError|syncError)\s*=/)
  for (const locale of ['base', 'en_US']) {
    const strings = JSON.parse(fs.readFileSync(path.join(root, 'resources', locale, 'element/string.json'), 'utf8')).string
    for (const name of ['huawei_legacy_sync_action', 'huawei_legacy_sync_running', 'huawei_legacy_sync_complete']) {
      assert.equal(strings.filter(item => item.name === name).length, 1)
    }
    assert.equal(strings.find(item => item.name === 'huawei_legacy_sync_action').value,
      locale === 'base' ? '同步历史账号' : 'Sync legacy accounts')
  }
  assert.equal(fs.readFileSync(path.join(root, 'ets/pages/HuaweiAccountManagementPage.ets')).subarray(0, 3).toString('hex'), 'efbbbf')
})
