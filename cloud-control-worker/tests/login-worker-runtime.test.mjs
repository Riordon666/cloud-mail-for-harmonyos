import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as miniflare from 'miniflare'

// These are synthetic credentials and reserved .test hosts, never production data.
const ANCHOR = 'https://anchor.runtime.test/api'
const CONTROL = 'https://control.runtime.test'
const CODE = 'runtime-only-one-use-code'
const SESSION = 'runtime-only-anchor-session'
const EMAIL = 'admin@anchor.runtime.test'
const IDENTITY = {
  huaweiUserId: 'runtime-verified-union-000001',
  unionId: 'runtime-verified-union-000001',
  openId: 'runtime-verified-open-000001',
  nickName: 'Runtime fixture',
  avatarUrl: ''
}
const FLOWS = [
  { path: '/api/platform/auth/huawei-anchor', upstream: '/oauth/huawei/platform-login',
    method: 'POST', body: { authorizationCode: CODE } },
  { path: '/api/platform/auth/anchor', upstream: '/huawei/identity',
    method: 'GET', body: { instanceToken: SESSION } }
]

// The installed Miniflare 5 alpha exposes convertV4MiniflareOptions. Its Node
// getD1Database proxy can hang; execute fixture SQL inside the actual workerd D1
// binding instead. This wrapper exists only in this in-memory test bundle: all
// application paths call the real, unmodified central Worker.
const bundle = await build({
  stdin: {
    contents: `import worker from './src/index.ts';
      export default { async fetch(request, env, ctx) {
        if (new URL(request.url).pathname === '/__runtime_fixture_sql') {
          const body = await request.json();
          if (body.migrations) {
            for (const sql of body.migrations) await env.DB.exec(sql);
            return Response.json({ applied: body.migrations.length });
          }
          return Response.json(await env.DB.prepare(body.query).all());
        }
        return worker.fetch(request, env, ctx);
      }};`,
    sourcefile: 'login-runtime-fixture.mjs',
    resolveDir: fileURLToPath(new URL('..', import.meta.url))
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  write: false
})

const migrationDirectory = new URL('../migrations/', import.meta.url)
const migrations = readdirSync(migrationDirectory).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFileSync(new URL(name, migrationDirectory), 'utf8')
    // D1 exec treats newlines as statement separators; preserve multiline SQL.
    .replace(/^\s*--.*$/gm, '').replace(/\r?\n/g, ' '))

function upstreamJson(data, status = 200) {
  return new miniflare.Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json' }
  })
}

async function fixture(t, respond) {
  const calls = []
  const options = {
    name: 'central-login-runtime-test',
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-08-20',
    cf: false,
    unsafeRegisterWorker: false,
    d1Databases: { DB: randomUUID() },
    bindings: {
      PLATFORM_JWT_SECRET: 'runtime-only-platform-jwt-secret-not-a-real-credential',
      ANCHOR_INSTANCE_API_BASE_URL: ANCHOR,
      SUPER_ADMIN_HUAWEI_IDS: `anchor:${EMAIL}`,
      ALLOWED_ORIGINS: ''
    },
    // This intercepts workerd's real outbound transport, not Node global fetch.
    // No request is forwarded to the network, even for an unexpected location.
    outboundService: async request => {
      const call = { url: request.url, method: request.method,
        authorization: request.headers.get('Authorization'), body: await request.text() }
      calls.push(call)
      return respond(call)
    }
  }
  const runtimeOptions = typeof miniflare.convertV4MiniflareOptions === 'function'
    ? { ...miniflare.convertV4MiniflareOptions(options), telemetry: { enabled: false } }
    : options
  const mf = new miniflare.Miniflare(runtimeOptions)
  t.after(() => mf.dispose())
  const query = async query => {
    const response = await mf.dispatchFetch(`${CONTROL}/__runtime_fixture_sql`, {
      method: 'POST', body: JSON.stringify({ query })
    })
    assert.equal(response.status, 200)
    return (await response.json()).results
  }
  const setup = await mf.dispatchFetch(`${CONTROL}/__runtime_fixture_sql`, {
    method: 'POST', body: JSON.stringify({ migrations })
  })
  assert.equal(setup.status, 200)
  assert.equal((await setup.json()).applied, migrations.length)
  const schema = await query("SELECT name FROM sqlite_master WHERE type IN ('table','index')")
  for (const name of ['platform_user', 'mail_instance', 'instance_binding', 'platform_audit_log',
    'legacy_anchor_binding', 'ux_instance_single_active_owner']) {
    assert.ok(schema.some(row => row.name === name), `Migration schema includes ${name}`)
  }
  return {
    calls, query,
    request(path, init) { return mf.dispatchFetch(CONTROL + path, init) },
    async call(flow, token = '') {
      return mf.dispatchFetch(CONTROL + flow.path, {
        method: flow.body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: token },
        body: flow.body ? JSON.stringify(flow.body) : undefined
      })
    }
  }
}

function assertIdentityCall(call, flow) {
  assert.equal(call.url, ANCHOR + flow.upstream)
  assert.equal(call.method, flow.method)
  if (flow.method === 'POST') {
    assert.deepEqual(JSON.parse(call.body), { authorizationCode: CODE })
    assert.equal(call.authorization, null)
  } else {
    assert.equal(call.authorization, SESSION)
    assert.equal(call.body, '')
  }
}

for (const flow of FLOWS) {
  test(`workerd ${flow.path} reaches upstream and returns business 401, not generic 500`, async t => {
    const f = await fixture(t, () => upstreamJson({ code: 401, message: 'Synthetic expired credential' }, 401))
    const response = await f.call(flow)
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.equal((await response.json()).code, 401)
    assert.equal(f.calls.length, 1)
    assertIdentityCall(f.calls[0], flow)
    assert.deepEqual(await f.query('SELECT COUNT(*) AS n FROM platform_user'), [{ n: 0 }])
  })

  test(`workerd ${flow.path} rejects redirects without forwarding credentials`, async t => {
    let redirectStatus = 302
    let location = 'https://attacker.runtime.test/credential-sink'
    const f = await fixture(t, () => new miniflare.Response('redirect body must not be trusted', {
      status: redirectStatus, headers: { Location: location }
    }))
    for (const status of [302, 307, 308]) {
      for (const destination of ['https://attacker.runtime.test/credential-sink',
        `${ANCHOR}/same-origin-credential-sink`]) {
        redirectStatus = status
        location = destination
        f.calls.length = 0
        const response = await f.call(flow)
        assert.equal(response.status, 502, `${status} ${destination}`)
        assert.equal(response.headers.get('Location'), null)
        const body = await response.json()
        assert.equal(body.code, 502)
        assert.match(body.message, /重定向/)
        assert.equal(JSON.stringify(body).includes(CODE), false)
        assert.equal(JSON.stringify(body).includes(SESSION), false)
        // The transport reconstructs Request.redirect; asserting request.redirect
        // here would not test the Worker's setting. Exactly one outbound request
        // proves real workerd did not follow either same- or cross-origin Location.
        assert.equal(f.calls.length, 1, `${status} must not follow ${destination}`)
        assertIdentityCall(f.calls[0], flow)
      }
    }
    assert.deepEqual(await f.query('SELECT COUNT(*) AS n FROM platform_user'), [{ n: 0 }])
  })
}

test('workerd UNBOUND Huawei login creates a member and usable platform session in local D1', async t => {
  const f = await fixture(t, call => {
    assert.equal(call.url, ANCHOR + FLOWS[0].upstream)
    return upstreamJson({ code: 200, data: { identity: IDENTITY, status: 'UNBOUND',
      bindToken: 'runtime-only-bind-proof' } })
  })
  const response = await f.call(FLOWS[0])
  assert.equal(response.status, 200)
  const data = (await response.json()).data
  assert.equal(data.user.huaweiUserId, IDENTITY.huaweiUserId)
  assert.equal(data.user.platformRole, 'MEMBER')
  assert.deepEqual(data.anchor, { status: 'UNBOUND', token: '', email: '', bindToken: 'runtime-only-bind-proof' })
  assert.equal(typeof data.token, 'string')
  assert.ok(data.token.length > 20)
  const bindings = await f.call({ path: '/api/platform/me/bindings' }, data.token)
  assert.equal(bindings.status, 200)
  assert.deepEqual((await bindings.json()).data, { bindingCount: 0, bindings: [] })
  assert.equal(f.calls.length, 1)
  assertIdentityCall(f.calls[0], FLOWS[0])
  assert.deepEqual(await f.query('SELECT huawei_user_id, platform_role FROM platform_user'),
    [{ huawei_user_id: IDENTITY.huaweiUserId, platform_role: 'MEMBER' }])
})

test('workerd BOUND and anchor-session logins verify one identity and preserve its D1 binding', async t => {
  const f = await fixture(t, call => {
    if (call.url === ANCHOR + FLOWS[0].upstream) {
      return upstreamJson({ code: 200, data: { identity: IDENTITY, status: 'BOUND', token: SESSION, email: EMAIL } })
    }
    if (call.url === ANCHOR + FLOWS[1].upstream) {
      return upstreamJson({ code: 200, data: { identity: IDENTITY, primaryEmail: EMAIL } })
    }
    assert.equal(call.url, `${ANCHOR}/my/loginUserInfo`)
    assert.equal(call.authorization, SESSION)
    return upstreamJson({ code: 200, data: { userId: 17, email: EMAIL, role: { name: 'admin' }, permKeys: ['*'] } })
  })
  for (const flow of FLOWS) {
    const before = f.calls.length
    const response = await f.call(flow)
    assert.equal(response.status, 200)
    const data = (await response.json()).data
    assert.equal(data.user.huaweiUserId, IDENTITY.huaweiUserId)
    assert.equal(data.user.platformRole, 'SUPER_ADMIN')
    assert.ok(data.token.length > 20)
    assert.equal(f.calls.length - before, 2)
    assertIdentityCall(f.calls[before], flow)
    const bindings = await f.call({ path: '/api/platform/me/bindings' }, data.token)
    assert.equal(bindings.status, 200)
    const own = (await bindings.json()).data
    assert.equal(own.bindingCount, 1)
    assert.equal(own.bindings[0].instanceId, 'riordon-cloud-mail')
    assert.equal(own.bindings[0].localEmail, EMAIL)
  }
  assert.deepEqual(await f.query('SELECT COUNT(*) AS n FROM platform_user'), [{ n: 1 }])
  assert.deepEqual(await f.query('SELECT local_user_key, local_email FROM instance_binding'),
    [{ local_user_key: '17', local_email: EMAIL }])
})

test('third-party target keeps the trusted Huawei broker but skips unrelated primary mailbox refresh', async t => {
  const f = await fixture(t, call => {
    assert.equal(call.url, ANCHOR + '/oauth/huawei/platform-login')
    assert.deepEqual(JSON.parse(call.body), { authorizationCode: CODE })
    return upstreamJson({ code: 200, data: { identity: IDENTITY, status: 'BOUND', token: SESSION, email: EMAIL } })
  })
  await f.query("INSERT INTO platform_user(platform_user_id,huawei_user_id,open_id) VALUES(0,'fixture-admin','fixture-admin')")
  await f.query("INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by) VALUES('external','External','https://external.runtime.test/api','external.runtime.test',0)")
  const response = await f.call({ ...FLOWS[0], body: { authorizationCode: CODE, targetInstanceId: 'external' } })
  assert.equal(response.status, 200)
  const data = (await response.json()).data
  assert.equal(data.user.huaweiUserId, IDENTITY.huaweiUserId)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(await f.query('SELECT * FROM instance_binding'), [])
  assert.equal((await f.call({ path: '/api/platform/me/bindings' }, data.token)).status, 200)
})

test('external target cannot skip the identity trust root or use an unregistered service', async t => {
  const f = await fixture(t, () => upstreamJson({ code: 401 }, 401))
  const body = { authorizationCode: CODE, targetInstanceId: 'missing' }
  assert.equal((await f.call({ ...FLOWS[0], body })).status, 404)
  assert.equal(f.calls.length, 0)
  await f.query("INSERT INTO platform_user(platform_user_id,huawei_user_id,open_id) VALUES(0,'fixture-admin','fixture-admin')")
  await f.query("INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by) VALUES('external','External','https://external.runtime.test/api','external.runtime.test',0)")
  assert.equal((await f.call({ ...FLOWS[0], body: { ...body, targetInstanceId: 'external' } })).status, 401)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(await f.query('SELECT * FROM platform_user WHERE platform_user_id<>0'), [])
})

function verifiedResponse(call) {
  if (call.url === ANCHOR + FLOWS[0].upstream) {
    return upstreamJson({ code: 200, data: { identity: IDENTITY, status: 'BOUND', token: SESSION, email: EMAIL } })
  }
  if (call.url === ANCHOR + '/my/loginUserInfo') {
    return upstreamJson({ code: 200, data: { userId: 17, email: EMAIL, role: { name: 'admin' }, permKeys: ['*'] } })
  }
  if (call.url === ANCHOR + '/huawei/me') {
    return upstreamJson({ code: 200, data: { primaryEmail: EMAIL } })
  }
  throw new Error('Unexpected synthetic upstream path')
}

test('workerd malformed JWT and JSON null return 401/400, and public bodies are bounded', async t => {
  const f = await fixture(t, () => { throw new Error('Invalid input must not reach upstream') })
  for (const token of ['broken', '%.%.%', 'e30.bnVsbA.AAAA', 'A'.repeat(9000)]) {
    const response = await f.call({ path: '/api/platform/me/bindings' }, token)
    assert.equal(response.status, 401)
    assert.equal((await response.json()).code, 401)
  }
  for (const body of ['null', '[]', '1', '"text"']) {
    const response = await f.request(FLOWS[0].path, { method: 'POST', body })
    assert.equal(response.status, 400)
  }
  const response = await f.request(FLOWS[0].path, { method: 'POST', body: JSON.stringify({ authorizationCode: 'x'.repeat(70000) }) })
  assert.equal(response.status, 413)
  assert.equal(f.calls.length, 0)
})

test('workerd D1 admin search supports long literal terms, Chinese, and percent without LIKE limits', async t => {
  const f = await fixture(t, verifiedResponse)
  const token = (await (await f.call(FLOWS[0])).json()).data.token
  const long = 'prefix_' + 'a'.repeat(70) + '@runtime.test'
  const chinese = '华为绑定名称搜索字面查询'.repeat(3)
  await f.query(`UPDATE platform_user SET nick_name='${long} ${chinese}'`)
  for (const keyword of [long, long.toUpperCase(), chinese]) {
    const response = await f.call({ path: '/api/platform/admin/bindings?keyword=' + encodeURIComponent(keyword) }, token)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.total, 1)
  }
  const percent = await f.call({ path: '/api/platform/admin/bindings?keyword=%25' }, token)
  assert.equal((await percent.json()).data.total, 0)
  const tooLong = await f.call({ path: '/api/platform/admin/bindings?keyword=' + 'x'.repeat(513) }, token)
  assert.equal(tooLong.status, 400)
})

test('workerd instance verification and legacy reads refuse redirects, malformed and oversized upstream bodies', async t => {
  let phase = 'login'
  let redirect = true
  const f = await fixture(t, call => {
    if (phase === 'verify' && call.url === ANCHOR + '/my/loginUserInfo') {
      return redirect ? new miniflare.Response('', { status: 302, headers: { Location: 'https://untrusted.runtime.test/data' } })
        : upstreamJson({ code: 200, data: null })
    }
    if (phase === 'import' && call.url === ANCHOR + '/huawei/me') {
      return redirect ? new miniflare.Response('', { status: 307, headers: { Location: 'https://untrusted.runtime.test/data' } })
        : upstreamJson({ code: 200, data: { primaryEmail: 'x'.repeat(300000) } })
    }
    return verifiedResponse(call)
  })
  const token = (await (await f.call(FLOWS[0])).json()).data.token
  for (const value of [true, false]) {
    redirect = value
    phase = 'verify'
    let response = await f.call({ path: '/api/platform/instances/riordon-cloud-mail/verify-binding', body: { instanceToken: SESSION } }, token)
    assert.equal(response.status, 502)
    phase = 'import'
    response = await f.call({ path: '/api/platform/admin/import-anchor-huawei', body: { instanceToken: SESSION } }, token)
    assert.equal(response.status, 502)
  }
  assert.equal(f.calls.some(call => call.url.includes('untrusted')), false)
})

test('workerd disable plus reactivation prevents an in-flight old lifecycle from reviving its binding', async t => {
  let started
  const probeStarted = new Promise(resolve => { started = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const f = await fixture(t, async call => {
    if (call.url === 'https://external.runtime.test/api/my/loginUserInfo') {
      started()
      await gate
      return upstreamJson({ code: 200, data: { userId: 77, email: 'old@external.runtime.test', role: { name: 'user' } } })
    }
    if (call.url === 'https://external.runtime.test/api/setting/websiteConfig') {
      return upstreamJson({ code: 200, data: { title: 'External' } })
    }
    return verifiedResponse(call)
  })
  const token = (await (await f.call(FLOWS[0])).json()).data.token
  await f.query("INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by) VALUES('external','External','https://external.runtime.test/api','external.runtime.test',1)")
  await f.query("INSERT INTO instance_binding(platform_user_id,instance_id,local_user_key,local_email) VALUES(1,'external','77','old@external.runtime.test')")
  const pending = f.call({ path: '/api/platform/instances/external/verify-binding', body: { instanceToken: 'synthetic-instance-session' } }, token)
  await probeStarted
  const disabled = await f.request('/api/platform/admin/instances/external', { method: 'DELETE', headers: { Authorization: token } })
  assert.equal(disabled.status, 200)
  const added = await f.call({ path: '/api/platform/admin/instances', body: { apiBaseUrl: 'https://external.runtime.test/api' } }, token)
  assert.equal(added.status, 200)
  release()
  assert.equal((await pending).status, 409)
  assert.deepEqual(await f.query("SELECT status,lifecycle_version FROM mail_instance WHERE instance_id='external'"),
    [{ status: 'ACTIVE', lifecycle_version: 3 }])
  assert.deepEqual(await f.query("SELECT status FROM instance_binding WHERE instance_id='external'"), [{ status: 'DISABLED' }])
})

test('workerd concurrent legacy sync is leased and an expired old holder cannot delete newer rows', async t => {
  let started
  const fetchStarted = new Promise(resolve => { started = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  let listCalls = 0
  const f = await fixture(t, async call => {
    if (call.url.startsWith(ANCHOR + '/huawei/admin/list?')) {
      const index = ++listCalls
      if (index === 1) { started(); await gate }
      return upstreamJson({ code: 200, data: { total: 1, list: [{ huaweiAccountId: index,
        primaryEmail: 'legacy-' + index + '@runtime.test', huaweiUserId: 'masked-' + index }] } })
    }
    return verifiedResponse(call)
  })
  const token = (await (await f.call(FLOWS[0])).json()).data.token
  const flow = { path: '/api/platform/admin/import-anchor-huawei', body: { instanceToken: SESSION } }
  const old = f.call(flow, token)
  await fetchStarted
  const busy = await f.call(flow, token)
  assert.equal(busy.status, 409)
  await f.query('UPDATE legacy_import_lease SET lease_until=0')
  const newer = await f.call(flow, token)
  assert.equal(newer.status, 200)
  release()
  assert.equal((await old).status, 409)
  assert.deepEqual(await f.query('SELECT source_account_id,primary_email FROM legacy_anchor_binding'),
    [{ source_account_id: 2, primary_email: 'legacy-2@runtime.test' }])
})
