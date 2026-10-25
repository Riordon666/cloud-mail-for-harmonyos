const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { randomBytes } = require('node:crypto')
const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')
const root = path.resolve(__dirname, '../mail/src/main/ets')

function load(file, imports, storage) {
  const source = fs.readFileSync(path.join(root, file + '.ets'), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2021,
    module: ts.ModuleKind.CommonJS } }).outputText
  const module = { exports: {} }
  new Function('require', 'module', 'exports', 'AppStorage', compiled)(key => {
    assert.ok(Object.hasOwn(imports, key), 'Unexpected import: ' + key)
    return imports[key]
  }, module, module.exports, storage)
  return module.exports
}

function runtime(handler = async () => ({ code: 200, data: null }), random = () => new Uint8Array(randomBytes(16))) {
  const session = { instanceId: 'a', apiBaseUrl: 'https://a.example/api', token: 'token-a', authEmail: 'a@test', sessionRevision: 1 }
  const storage = { get: key => session[key], set: (key, value) => { session[key] = value },
    setOrCreate: (key, value) => { session[key] = value } }
  const { RequestScope } = load('common/RequestScope', {}, storage)
  const scope = load('common/AdminRequestScope', { './RequestScope': { RequestScope }, './SessionService': {
    SessionService: { getActiveInstanceId: () => session.instanceId, getApiBaseUrl: () => session.apiBaseUrl,
      getToken: () => session.token } } }, storage)
  const calls = []
  class ApiException extends Error { constructor(code, message) { super(message); this.code = code } }
  const request = async (method, url, body) => {
    const call = { method, url, body: body ? JSON.parse(body) : null }
    calls.push(call)
    return handler(call, session, calls.length)
  }
  const http = { ApiException, ApiResponse: class {}, QueryParameter: class {
    constructor(name, value) { this.name = name; this.value = value }
  }, HttpClient: {
    appendQuery: (url, parameters) => url + '?' + new URLSearchParams(parameters.map(p => [p.name, p.value])),
    get: url => request('GET', url), put: (url, body) => request('PUT', url, body),
    post: (url, body) => request('POST', url, body), delete: url => request('DELETE', url)
  } }
  const api = load('api/AdminApi', { '../common/HttpClient': http, '../common/AdminRequestScope': scope,
    '../common/RequestScope': { RequestScope } }, storage)
  const service = load('common/AdminService', { './HttpClient': http, '../api/AdminApi': api,
    '@kit.CryptoArchitectureKit': { cryptoFramework: { createRandom: () => ({ generateRandomSync: () => ({ data: random() }) }) } },
    './AdminRequestScope': scope, './RequestScope': { RequestScope } }, storage)
  return { ...api, ...service, ...scope, session, calls }
}

const policy = { roleId: 4, name: 'Member', permIds: [1, 2], banEmail: ['blocked.test'], banEmailType: 1,
  availDomain: ['owned.test'], description: 'policy', sendType: 'day', sendCount: 37, accountCount: 9,
  sort: 17, key: 'member', isDefault: 1 }

test('permission tree accepts backend leaves without children and retains all button permissions', async () => {
  // The Cloud Mail API adds children only to parent rows, not to leaf rows.
  const data = [{ permId: 1, name: 'Mail', type: 1, children: [
    { permId: 11, name: 'Read', type: 2 },
    { permId: 12, name: 'Send', type: 2, children: null },
    { permId: 13, name: 'Delete', type: 2, children: [] },
    { permId: 14, name: 'More', type: 1, children: [{ permId: 15, name: 'Export', type: 2 }] }
  ] }]
  const app = runtime(async () => ({ code: 200, data: JSON.parse(JSON.stringify(data)) }))
  const permissions = await app.AdminService.getPermissions()
  assert.deepEqual(permissions.map(p => [p.id, p.name]), [
    ['11', 'Read'], ['12', 'Send'], ['13', 'Delete'], ['15', 'Export']
  ])
  assert.equal(app.calls[0].url, '/role/tree')
  assert.equal(app.calls.length, 1)
})

test('malformed permission-tree branches fail closed rather than exposing a partial editable tree', async () => {
  for (const children of [{ permId: 11 }, 'invalid', 42]) {
    const app = runtime(async () => ({ code: 200, data: [
      { permId: 1, name: 'Mail', type: 1, children: [{ permId: 11, name: 'Read', type: 2 }] },
      { permId: 2, name: 'Users', type: 1, children }
    ] }))
    await assert.rejects(app.AdminService.getPermissions(), /permission/i)
    assert.equal(app.calls.length, 1)
  }
  const invalidRoot = runtime(async () => ({ code: 200, data: { list: [] } }))
  await assert.rejects(invalidRoot.AdminService.getPermissions(), /permission/i)
})

test('role edit fetches fresh policies and changes only exposed name/permissions', async () => {
  const app = runtime(async call => ({ code: 200, data: call.method === 'GET' ? [policy] : null }))
  await app.AdminApi.updateRole(4, 'Renamed', [2, 9])
  const body = app.calls[1].body
  for (const key of ['banEmail', 'banEmailType', 'availDomain', 'description', 'sendType', 'sendCount', 'accountCount', 'sort']) {
    assert.deepEqual(body[key], policy[key], key)
  }
  assert.equal(body.name, 'Renamed'); assert.deepEqual(body.permIds, [2, 9])
  assert.equal(body.roleId, 4); assert.equal('key' in body, false); assert.equal('isDefault' in body, false)
})

test('missing/incomplete role never overwrites policy with defaults', async () => {
  for (const data of [null, [], [{ roleId: 4, name: 'incomplete' }]]) {
    const app = runtime(async () => ({ code: 200, data }))
    await assert.rejects(app.AdminApi.updateRole(4, 'New', [1]))
    assert.equal(app.calls.length, 1)
  }
})

test('switching instance while fetching role prevents PUT to a different instance', async () => {
  const app = runtime(async (call, session) => {
    session.instanceId = 'b'; session.sessionRevision++
    return { code: 200, data: [policy] }
  })
  await assert.rejects(app.AdminApi.updateRole(4, 'New', [1]))
  assert.equal(app.calls.length, 1)
})

test('server user pagination and filters reach users beyond the first 50', async () => {
  const users = Array.from({ length: 73 }, (_, index) => ({ userId: index + 1, email: `user${index + 1}@test`,
    type: 4, status: index % 2, isDel: index === 69 ? 1 : 0, sendCount: 0 }))
  const app = runtime(async call => {
    const query = new URL(call.url, 'https://test').searchParams
    let list = users.filter(u => u.email.startsWith(query.get('email')))
    const status = Number(query.get('status'))
    if (status >= 0) list = list.filter(u => u.status === status && u.isDel === 0)
    if (query.get('isDel') === '1') list = list.filter(u => u.isDel === 1)
    const size = Number(query.get('size')), page = Number(query.get('num'))
    return { code: 200, data: { total: list.length, list: list.slice((page - 1) * size, page * size) } }
  })
  const fourth = await app.AdminService.getUsers('', '全部', 4, 20)
  assert.equal(fourth.total, 73); assert.equal(fourth.list.length, 13); assert.equal(fourth.list[0].id, 61)
  const deleted = await app.AdminService.getUsers('user7', '已删除', 1, 20)
  assert.deepEqual(deleted.list.map(u => u.id), [70]); assert.equal(deleted.list[0].deleted, true)
  const disabled = await app.AdminService.getUsers('', '禁用', 1, 20)
  assert.ok(disabled.list.every(u => u.status === '禁用' && !u.deleted)); assert.equal(disabled.total, 35)
})

test('mail cursor requests server filters, excludes deleted mail and avoids body requests', async () => {
  const mails = Array.from({ length: 73 }, (_, index) => ({ emailId: 73 - index, sendEmail: 'sender@test',
    toEmail: 'receiver@test', subject: 'subject', createTime: '2026-09-26 00:00:00', isDel: 0 }))
  const app = runtime(async call => {
    const query = new URL(call.url, 'https://test').searchParams
    for (const [key, value] of Object.entries({ native: '1', isDel: '0', full: '0', toEmail: 'receiver', sendEmail: 'sender', subject: 'ject' })) {
      assert.equal(query.get(key), value)
    }
    const cursor = Number(query.get('emailId'))
    return { code: 200, data: { nativeFilters: 1, list: mails.filter(m => !cursor || m.emailId < cursor).slice(0, 50) } }
  })
  const first = await app.AdminService.getMails(' receiver ', 'sender', 'ject', 0, 50, '')
  const second = await app.AdminService.getMails('receiver', 'sender', 'ject', first.nextCursor, 50, '')
  assert.equal(first.hasMore, true); assert.equal(second.hasMore, false)
  assert.equal(new Set([...first.list, ...second.list].map(m => m.id)).size, 73)
})

test('older backend cannot silently return unfiltered admin mail', async () => {
  const app = runtime(async () => ({ code: 200, data: { list: [] } }))
  await assert.rejects(app.AdminService.getMails('', '', '', 0, 50, ''), /更新服务端/)
})

test('date filters use real local day/week boundaries encoded with timezone', () => {
  const app = runtime(), now = new Date(2026, 8, 26, 16, 30).getTime()
  assert.equal(app.AdminService.getMailStartTime('全部', now), '')
  assert.equal(new Date(app.AdminService.getMailStartTime('今天', now)).getTime(), new Date(2026, 8, 26).getTime())
  assert.equal(new Date(app.AdminService.getMailStartTime('本周', now)).getTime(), new Date(2026, 8, 21).getTime())
})

test('new filter/page cancels older responses; session round trip invalidates list tickets', () => {
  const app = runtime(), gate = new app.AdminRequestGate()
  const first = gate.start(), next = gate.start()
  assert.equal(gate.isCurrent(first), false); assert.equal(gate.isCurrent(next), true)
  app.session.sessionRevision += 2
  assert.equal(gate.isCurrent(next), false)
  const active = gate.start(); gate.cancel(); assert.equal(gate.isCurrent(active), false)
})

test('service results from changed sessions are rejected', async () => {
  const app = runtime(async (call, session) => {
    session.sessionRevision++
    return { code: 200, data: { list: [], total: 0, nativeFilters: 1 } }
  })
  await assert.rejects(app.AdminService.getUsers('', '全部', 1, 20))
  await assert.rejects(app.AdminService.getMails('', '', '', 0, 50, ''))
})

test('N registration codes are distinct crypto-generated one-use codes with 30-day expiry', async () => {
  const app = runtime(), start = Date.now()
  const result = await app.AdminService.generateRegistrationCodes(20, '4')
  assert.equal(result.success, true); assert.equal(result.generated, 20); assert.equal(app.calls.length, 20)
  assert.equal(new Set(app.calls.map(c => c.body.code)).size, 20)
  for (const call of app.calls) {
    assert.match(call.body.code, /^HM-[a-f0-9]{32}$/); assert.equal(call.body.count, 1)
    assert.equal(call.body.roleId, 4)
    assert.ok(Math.abs(Date.parse(call.body.expireTime) - start - 30 * 86400000) < 3000)
  }
})

test('registration generation validates batch count, role and expiry before writes', async () => {
  for (const args of [[0, '4'], [21, '4'], [1.5, '4'], [NaN, '4'], [1, 'user'], [1, '4', 0], [1, '4', 366]]) {
    const app = runtime(); assert.equal((await app.AdminService.generateRegistrationCodes(...args)).success, false)
    assert.equal(app.calls.length, 0)
  }
})

test('duplicate random output fails before any registration code is sent', async () => {
  const app = runtime(undefined, () => new Uint8Array(16))
  const result = await app.AdminService.generateRegistrationCodes(2, '4')
  assert.equal(result.success, false); assert.equal(result.generated, 0); assert.equal(app.calls.length, 0)
})

test('partial generation honestly reports confirmed count and does not retry uncertain POST', async () => {
  const app = runtime(async (call, session, count) => {
    if (count === 3) throw new Error('network timeout')
    return { code: 200, data: null }
  })
  const result = await app.AdminService.generateRegistrationCodes(5, '4', 7)
  assert.equal(result.success, false); assert.equal(result.generated, 2); assert.equal(app.calls.length, 3)
  assert.match(result.message, /2 \/ 5/); assert.match(result.message, /未确认/)
})

test('switching instances stops registration batch and multi-step user edits', async () => {
  const app = runtime(async (call, session) => {
    session.sessionRevision++
    return { code: 200, data: null }
  })
  const result = await app.AdminService.generateRegistrationCodes(5, '4')
  assert.equal(result.success, false); assert.equal(app.calls.length, 1)
  app.calls.length = 0
  const edited = await app.AdminService.updateUser(5, 'password', '4', '正常')
  assert.equal(edited.success, false); assert.equal(app.calls.length, 1)
})

test('registration list follows full-array code-prefix contract without fictitious server pagination', async () => {
  const codes = Array.from({ length: 123 }, (_, index) => ({ regKeyId: index + 1,
    code: 'HM-' + index, roleId: 4, count: index === 0 ? 0 : 3, createTime: '2026-10-22' }))
  const app = runtime(async () => ({ code: 200, data: codes }))
  const list = await app.AdminService.getRegistrationCodes('  HM-  ')
  const query = new URL(app.calls[0].url, 'https://test').searchParams
  assert.equal(query.get('code'), 'HM-')
  assert.equal(query.has('num'), false); assert.equal(query.has('size'), false)
  assert.equal(list.length, 123)
  assert.equal(list[0].used, true); assert.equal(list[122].used, false)
})

test('registration list rejects changed sessions and malformed paginated envelopes', async () => {
  const changed = runtime(async (call, session) => {
    session.sessionRevision++
    return { code: 200, data: [] }
  })
  await assert.rejects(changed.AdminService.getRegistrationCodes())
  const malformed = runtime(async () => ({ code: 200, data: { list: [] } }))
  await assert.rejects(malformed.AdminService.getRegistrationCodes())
})

test('analytics preserves real zeros, requests device timezone, and rejects missing statistics', async () => {
  const data = { numberCount: { normalUserTotal: 0, normalReceiveTotal: 0, normalSendTotal: 0 },
    daySendTotal: 0, userDayCount: [], emailDayCount: { receiveDayCount: [], sendDayCount: [] } }
  const app = runtime(async () => ({ code: 200, data }))
  const result = await app.AdminService.getAnalytics('Europe/Berlin')
  assert.match(decodeURIComponent(app.calls[0].url), /Europe\/Berlin/)
  assert.equal(result.stats.totalUsers, 0); assert.equal(result.stats.totalEmails, 0)
  for (const invalid of [null, {}, { ...data, daySendTotal: undefined },
    { ...data, numberCount: { ...data.numberCount, normalUserTotal: NaN } }]) {
    const bad = runtime(async () => ({ code: 200, data: invalid }))
    await assert.rejects(bad.AdminService.getAnalytics())
  }
  const changed = runtime(async (call, session) => {
    session.sessionRevision++
    return { code: 200, data }
  })
  await assert.rejects(changed.AdminService.getAnalytics())
})

test('analytics selects the latest seven completed backend dates from ascending or shuffled fifteen-day results', async () => {
  const dates = Array.from({ length: 15 }, (_, i) => '2026-10-' + String(i + 10).padStart(2, '0'))
  const shuffled = [14, 1, 10, 3, 12, 5, 8, 7, 6, 9, 2, 11, 4, 13, 0].map(i => dates[i])
  for (const order of [dates, shuffled]) {
    const data = { numberCount: { normalUserTotal: 300, normalReceiveTotal: 500, normalSendTotal: 200 },
      daySendTotal: 5, userDayCount: order.map(date => ({ date, total: Number(date.slice(-2)) })),
      emailDayCount: {
        receiveDayCount: dates.map(date => ({ date, total: Number(date.slice(-2)) * 2 })),
        sendDayCount: [...dates].reverse().map(date => ({ date, total: Number(date.slice(-2)) * 3 }))
      } }
    const app = runtime(async () => ({ code: 200, data }))
    const result = await app.AdminService.getAnalytics()
    assert.deepEqual(result.trend.map(row => row.date), dates.slice(-7))
    for (const row of result.trend) {
      assert.equal(row.users, Number(row.date.slice(-2)))
      assert.equal(row.emails, row.users * 5)
    }
    assert.equal(result.stats.totalUsers, 300)
    assert.equal(result.stats.totalEmails, 700)
    assert.deepEqual(data.userDayCount.map(row => row.date), order, 'does not mutate the server response')
  }
})

test('analytics keeps fewer than seven returned dates without inventing missing days or zero-valued rows', async () => {
  const dates = ['2026-10-24', '2026-10-19', '2026-10-22']
  const data = { numberCount: { normalUserTotal: 3, normalReceiveTotal: 9, normalSendTotal: 12 },
    daySendTotal: 2, userDayCount: dates.map(date => ({ date, total: 1 })),
    emailDayCount: { receiveDayCount: dates.map(date => ({ date, total: 3 })),
      sendDayCount: dates.map(date => ({ date, total: 4 })) } }
  const app = runtime(async () => ({ code: 200, data }))
  const result = await app.AdminService.getAnalytics()
  assert.deepEqual(result.trend.map(row => row.date), [...dates].sort())
  assert.ok(result.trend.every(row => row.users === 1 && row.emails === 7))
  const chinese = JSON.parse(fs.readFileSync(path.join(root, '../resources/base/element/string.json'), 'utf8'))
  const english = JSON.parse(fs.readFileSync(path.join(root, '../resources/en_US/element/string.json'), 'utf8'))
  assert.equal(chinese.string.find(row => row.name === 'review_ui_last_7_days').value, '最近 7 个完整日')
  assert.equal(english.string.find(row => row.name === 'review_ui_last_7_days').value, 'Last 7 complete days')
})
