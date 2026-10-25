import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import * as miniflare from 'miniflare'

const SECRET = 'synthetic-platform-jwt-webhook-routes-only'
const TOKEN = 'synthetic-mailbox-token-routes-only'
const BASE = 'https://mail.webhook-routes.test/api'
const CONTROL = 'https://control.webhook-routes.test'
const ADMIN_PATH = '/api/platform/admin/instances/external/push-webhook'
const bundle = await build({ stdin: { contents: `import worker from './src/index.ts';
  export default {async fetch(request,env,ctx) {
    if(new URL(request.url).pathname==='/__fixture') {
      const body=await request.json();
      if(body.migrations){for(const sql of body.migrations)await env.DB.exec(sql);return Response.json({ok:true});}
      return Response.json(await env.DB.prepare(body.query).bind(...(body.args||[])).all());
    }
    return worker.fetch(request,env,ctx);
  }};`, resolveDir: fileURLToPath(new URL('..', import.meta.url)), sourcefile: 'webhook-routes-runtime.mjs' },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false })
const directory = new URL('../migrations/', import.meta.url)
const migrations = readdirSync(directory).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFileSync(new URL(name, directory), 'utf8').replace(/^\s*--.*$/gm, '').replace(/\r?\n/g, ' '))
function jwt(userId = 1, role = 'SUPER_ADMIN') {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const input = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub: userId, huaweiUserId: 'synthetic-' + userId,
    role, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })
  return 'Bearer ' + input + '.' + createHmac('sha256', SECRET).update(input).digest('base64url')
}
async function fixture(t) {
  const calls = []
  const state = { messages: [], onIdentity: null }
  const options = { name: 'webhook-real-routes', modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-08-20', cf: false, unsafeRegisterWorker: false, d1Databases: { DB: randomUUID() },
    bindings: { PLATFORM_JWT_SECRET: SECRET, PUSH_POLL_KEY: randomBytes(32).toString('base64'),
      ANCHOR_INSTANCE_API_BASE_URL: 'https://anchor.webhook-routes.test/api', SUPER_ADMIN_HUAWEI_IDS: '', ALLOWED_ORIGINS: '' },
    outboundService: async request => {
      const url = new URL(request.url)
      assert.equal(url.origin, 'https://mail.webhook-routes.test', 'No other service or Huawei call is allowed in this test')
      assert.equal(request.headers.get('Authorization'), TOKEN)
      calls.push({ path: url.pathname, query: url.searchParams })
      let data
      if (url.pathname === '/api/my/loginUserInfo') {
        if (state.onIdentity) await state.onIdentity()
        data = { userId: '17', email: 'owner@webhook-routes.test' }
      } else {
        assert.equal(url.pathname, '/api/email/list')
        assert.equal(url.searchParams.get('full'), '0')
        data = { list: state.messages }
      }
      return new miniflare.Response(JSON.stringify({ code: 200, data }), { headers: { 'Content-Type': 'application/json' } })
    } }
  const mf = new miniflare.Miniflare(typeof miniflare.convertV4MiniflareOptions === 'function'
    ? { ...miniflare.convertV4MiniflareOptions(options), telemetry: { enabled: false } } : options)
  t.after(() => mf.dispose())
  const request = (path, method = 'GET', authorization = '', body) => mf.dispatchFetch(CONTROL + path,
    { method, headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const query = async (query, ...args) => {
    const response = await request('/__fixture', 'POST', '', { query, args })
    assert.equal(response.status, 200)
    return (await response.json()).results
  }
  assert.equal((await request('/__fixture', 'POST', '', { migrations })).status, 200)
  await query(`INSERT INTO platform_user(platform_user_id,huawei_user_id,open_id,platform_role)
    VALUES(1,'synthetic-1','open-1','SUPER_ADMIN'),(2,'synthetic-2','open-2','MEMBER')`)
  await query(`INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by)
    VALUES('external','External',?,'mail.webhook-routes.test',1)`, BASE)
  await query(`INSERT INTO instance_binding(platform_user_id,instance_id,local_user_key,local_email)
    VALUES(1,'external','17','owner@webhook-routes.test'),(2,'external','18','unconsented@webhook-routes.test')`)
  const until = async (sql, predicate) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await query(sql)
      if (predicate(result)) return result
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail('Background work did not reach the expected durable state')
  }
  return { request, query, state, calls, until }
}

test('real index protects webhook management, signs one-time key responses and exposes no-store public ingress', async t => {
  const f = await fixture(t)
  for (const method of ['GET', 'POST', 'DELETE']) {
    assert.equal((await f.request(ADMIN_PATH, method)).status, 401)
    // A signed JWT claiming SUPER_ADMIN must not override the current DB role.
    assert.equal((await f.request(ADMIN_PATH, method, jwt(2, 'SUPER_ADMIN'))).status, 403)
  }
  const issued = await f.request(ADMIN_PATH, 'POST', jwt())
  assert.equal(issued.status, 200)
  assert.equal(issued.headers.get('Cache-Control'), 'no-store')
  const key = (await issued.json()).data
  assert.match(key.secret, /^[A-Za-z0-9_-]{43}$/)
  const status = await f.request(ADMIN_PATH, 'GET', jwt())
  assert.equal(status.status, 200)
  assert.equal(status.headers.get('Cache-Control'), 'no-store')
  const info = (await status.json()).data
  assert.equal(info.webhookPath, '/v1/push/webhook')
  assert.equal('secret' in info, false)
  assert.equal('token_hash' in info, false)
  const accepted = await f.request('/v1/push/webhook', 'POST', key.secret, { content: 'must-not-be-parsed' })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual((await accepted.json()).data, { accepted: true })
  const wrongMethod = await f.request('/v1/push/webhook', 'GET', key.secret)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('Cache-Control'), 'no-store')
  await f.until('SELECT instance_id FROM push_webhook_wake', rows => rows.length === 0)
  assert.deepEqual(f.calls, [], 'Without an explicitly registered polling source no mailbox is contacted')
  assert.equal((await f.request(ADMIN_PATH, 'DELETE', jwt())).status, 200)
  assert.equal((await f.request('/v1/push/webhook', 'POST', key.secret, {})).status, 401)
})

test('real index immediately acknowledges webhook then its actual waitUntil wakes only the consented mailbox', async t => {
  const f = await fixture(t)
  const registration = { deviceId: randomUUID(), appProfileId: randomUUID(), pushToken: 'synthetic-push-token', enabled: true,
    instanceId: 'external', cloudPollConsent: true, mailboxToken: TOKEN }
  assert.equal((await f.request('/v1/push/devices', 'POST', jwt(), registration)).status, 200)
  const key = (await (await f.request(ADMIN_PATH, 'POST', jwt())).json()).data
  const before = f.calls.length
  let announce, release
  const reached = new Promise(resolve => { announce = resolve })
  const barrier = new Promise(resolve => { release = resolve })
  f.state.onIdentity = async () => { announce(); await barrier }
  f.state.messages = [{ emailId: '101', type: 0, status: 0, unread: 0, isDel: 0,
    name: 'Verified sender', subject: 'Verified subject', createTime: new Date().toISOString() }]
  let timeout
  const deadline = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Webhook waited for mailbox IO instead of ACKing')), 2000) })
  t.after(() => clearTimeout(timeout))
  try {
    const response = await Promise.race([f.request('/v1/push/webhook', 'POST', key.secret,
      { localUserId: '18', sender: 'Untrusted sender', subject: 'Untrusted subject', content: 'private body', code: '123456' }), deadline])
    clearTimeout(timeout)
    assert.equal(response.status, 200)
    await reached
    assert.deepEqual(await f.query('SELECT event_id FROM push_event'), [])
    assert.equal(f.calls.length, before + 1)
  } finally { release() }
  const events = await f.until('SELECT event_id,local_user_key,sender,subject FROM push_event', rows => rows.length === 1)
  assert.deepEqual(events, [{ event_id: 'instance:external:mail:101', local_user_key: '17',
    sender: 'Verified sender', subject: 'Verified subject' }])
  await f.until('SELECT instance_id FROM push_webhook_wake', rows => rows.length === 0)
  assert.equal(f.calls.length, before + 2)
  assert.equal(f.calls.at(-1).query.get('timeSort'), '1')
  assert.deepEqual(await f.query('SELECT app_profile_id,status FROM push_delivery'),
    [{ app_profile_id: registration.appProfileId, status: 'PENDING' }])
})

test('real index publishes a static anonymous guide without scripts or issued credentials', async t => {
  const f = await fixture(t)
  const key = (await (await f.request(ADMIN_PATH, 'POST', jwt())).json()).data
  const response = await f.request('/push-webhook-guide')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('Content-Type'), /^text\/html/)
  assert.match(response.headers.get('Content-Security-Policy'), /default-src 'none'/)
  const html = await response.text()
  assert.equal(/<script\b/i.test(html), false)
  assert.equal(/\son[a-z]+\s*=/i.test(html), false)
  assert.equal(/javascript:/i.test(html), false)
  assert.ok(html.includes('https://control.riordon.xyz/v1/push/webhook'))
  assert.ok(html.includes('云笺集 · Webhook 接入说明 · 1.3.0'))
  assert.ok(html.includes('为需要通知的每个邮箱分别开启新邮件通知'))
  assert.ok(html.includes('第三方实例的邮箱需分别明确同意云端代查'))
  assert.ok(html.includes('切换实例或邮箱查看邮件，不会关闭其他已授权邮箱的通知'))
  assert.ok(html.includes('关闭某个邮箱的通知、退出该邮箱或解除绑定，只停止对应订阅'))
  assert.ok(html.includes('退出全部账号会停止全部订阅'))
  assert.ok(html.includes('1.2.3 等旧版本仍按单邮箱通知工作'))
  assert.equal(html.includes('切换实例/邮箱或退出后旧通知停止'), false)
  for (const privateValue of [key.secret, SECRET, TOKEN, jwt()]) assert.equal(html.includes(privateValue), false)
  assert.deepEqual(f.calls, [])
})
