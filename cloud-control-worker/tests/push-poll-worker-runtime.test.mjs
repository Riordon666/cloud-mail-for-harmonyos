import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as miniflare from 'miniflare'

// All mailbox sessions/keys are synthetic; all outbound transport is handled
// locally. No production host, D1 binding, Huawei request or credential is used.
const CONTROL = 'https://control.poll.test'
const BASE = 'https://mail.poll.test/api'
const SESSION = 'synthetic-mailbox-session-only'
const bundle = await build({ stdin: { contents: `
  import {preparePollRegistration,pollMailboxes,pollMailboxWakes,createPollBudget} from './src/push-poll.ts';
  import {enqueueMailPushEvent,registerPushDevice} from './src/push.ts';
  import {PushError} from './src/push-common.ts';
  export default {async fetch(request,env) {
    const body=await request.json(); const path=new URL(request.url).pathname;
    try {
      if(path==='/fixture') {
        if(body.migrations) { for(const sql of body.migrations) await env.DB.exec(sql); return Response.json({ok:true}); }
        return Response.json(await env.DB.prepare(body.query).bind(...(body.args||[])).all());
      }
      if(path==='/register') {
        const prepared=await preparePollRegistration(env,body.context,body.body);
        if(body.pause) { const r=await fetch('https://barrier.poll.test/registration'); await r.body?.cancel(); }
        await env.DB.batch(prepared.persistStatements); return Response.json({ok:true});
      }
      if(path==='/register-real') return Response.json(await registerPushDevice(new Request(request.url,
        {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),env,1));
      if(path==='/poll'||path==='/wake') {
        const enqueue=async(event,instanceId,guard)=>{
          if(event.emailId===body.failBefore) throw new PushError(502,'synthetic enqueue failure');
          const result=await enqueueMailPushEvent(env,event,instanceId,Date.now(),guard);
          if(event.emailId===body.failAfter) throw new PushError(502,'synthetic lost acknowledgement');
          return result;
        };
        const budget=createPollBudget(body.expired ? Date.now()-1 : Date.now()+18000);
        if(body.mailBudget!==undefined)budget.remainingMails=body.mailBudget;
        if(path==='/wake') await pollMailboxWakes(env,enqueue,body.instanceId,budget);
        else await pollMailboxes(env,enqueue,budget);
        return Response.json({ok:true});
      }
      return new Response('',{status:404});
    } catch(error) { return Response.json({error:error instanceof PushError?error.message:'internal'},
      {status:error instanceof PushError?error.status:500}); }
  }};`, resolveDir: fileURLToPath(new URL('..', import.meta.url)), sourcefile: 'poll-runtime.mjs' },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false })
const migrationDir = new URL('../migrations/', import.meta.url)
const migrations = readdirSync(migrationDir).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFileSync(new URL(name, migrationDir), 'utf8').replace(/^\s*--.*$/gm, '').replace(/\r?\n/g, ' '))

function mail(emailId, overrides = {}) {
  return { emailId, type: 0, status: 0, unread: 0, isDel: 0,
    name: 'Synthetic Sender', subject: 'Synthetic subject', createTime: new Date().toISOString(), ...overrides }
}
function barrier() {
  let enteredResolve, releaseResolve
  return { entered: new Promise(resolve => { enteredResolve = resolve }),
    release: () => releaseResolve(), hit: async () => { enteredResolve(); await new Promise(resolve => { releaseResolve = resolve }) } }
}
async function fixture(t) {
  const requests = []
  const state = { list: [], status: 200, code: 200, userId: '17', email: 'owner@poll.test',
    handler: null, registrationBarrier: null }
  const options = { name: 'cloud-poll-runtime', modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-08-20', cf: false, unsafeRegisterWorker: false, d1Databases: { DB: randomUUID() },
    bindings: { PUSH_POLL_KEY: randomBytes(32).toString('base64'), PLATFORM_JWT_SECRET: 'synthetic-unused-platform-secret' },
    outboundService: async request => {
      const url = new URL(request.url)
      if (url.origin === 'https://barrier.poll.test') {
        assert.ok(state.registrationBarrier)
        await state.registrationBarrier.hit()
        return new miniflare.Response('{}')
      }
      assert.equal(url.origin, 'https://mail.poll.test')
      requests.push({ path: url.pathname, query: url.searchParams, authorization: request.headers.get('Authorization') })
      if (state.handler) {
        const result = await state.handler(request, url)
        if (result) return result
      }
      const data = url.pathname === '/api/my/loginUserInfo' ? { userId: state.userId, email: state.email }
        : { list: state.list }
      assert.ok(['/api/my/loginUserInfo', '/api/email/list'].includes(url.pathname))
      return new miniflare.Response(JSON.stringify({ code: state.code, data }), { status: state.status,
        headers: { 'Content-Type': 'application/json' } })
    } }
  const mf = new miniflare.Miniflare(typeof miniflare.convertV4MiniflareOptions === 'function'
    ? { ...miniflare.convertV4MiniflareOptions(options), telemetry: { enabled: false } } : options)
  t.after(() => mf.dispose())
  const call = (path, body = {}) => mf.dispatchFetch(CONTROL + path,
    { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
  const query = async (query, ...args) => {
    const response = await call('/fixture', { query, args })
    assert.equal(response.status, 200)
    return (await response.json()).results
  }
  assert.equal((await call('/fixture', { migrations })).status, 200)
  await query("INSERT INTO platform_user(platform_user_id,huawei_user_id,open_id) VALUES(1,'poll-fixture-owner','poll-fixture-open')")
  await query("INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by) VALUES('external','External',?,'mail.poll.test',1)", BASE)
  await query("INSERT INTO instance_binding(binding_id,platform_user_id,instance_id,local_user_key,local_email) VALUES(1,1,'external','17','owner@poll.test')")
  const context = { appProfileId: randomUUID(), deviceId: randomUUID(), bindingId: 1, instanceId: 'external',
    platformUserId: 1, localUserKey: '17', localEmail: 'owner@poll.test', baseUrl: BASE }
  const device = async (ctx = context) => {
    const now = Date.now()
    const proof = createHmac('sha256', 'synthetic-unused-platform-secret')
      .update('push-revoke-v1\n' + ctx.deviceId + '\n' + ctx.appProfileId).digest('base64url')
    const proofHash = createHash('sha256').update(proof).digest('base64url')
    await query(`INSERT INTO push_device(app_profile_id,device_id,platform_user_id,binding_id,local_user_key,local_email,
      push_token,token_hash,revoke_hash,status,created_at,updated_at,expires_at)
      VALUES(?,?,?,?,?,?,'synthetic-push-token',?,?,'ACTIVE',?,?,?)`,
    ctx.appProfileId, ctx.deviceId, ctx.platformUserId, ctx.bindingId, ctx.localUserKey, ctx.localEmail,
    randomUUID(), proofHash, now - 1000, now, now + 86400000)
  }
  await device()
  const register = (body = {}, ctx = context, pause = false) => call('/register', { context: ctx,
    body: { cloudPollConsent: true, mailboxToken: SESSION, ...body }, pause })
  const due = async () => {
    await query('UPDATE push_poll_source SET next_poll_at=0,lease_until=0')
    await query('UPDATE push_poll_tick SET minute=-1')
  }
  const poll = async (body = {}) => { await due(); return call('/poll', body) }
  const addWake = async (instanceId = 'external') => {
    const now = Date.now()
    await query(`INSERT INTO push_webhook_config(instance_id,api_base_url,token_hash,status,created_by,updated_by,created_at,updated_at)
      VALUES(?,?,'synthetic-webhook-hash','ACTIVE',1,1,?,?) ON CONFLICT(instance_id) DO NOTHING`, instanceId, BASE, now, now)
    await query(`INSERT INTO push_webhook_wake(instance_id,wake_id,generation,requested_at,next_attempt_at)
      VALUES(?,?,1,?,?) ON CONFLICT(instance_id) DO UPDATE SET generation=generation+1,
      requested_at=MAX(requested_at+1,excluded.requested_at),next_attempt_at=MIN(next_attempt_at,excluded.next_attempt_at)`,
    instanceId, randomUUID(), now, now)
  }
  const resumeWake = async (body = {}) => {
    await query('UPDATE push_webhook_wake SET next_attempt_at=0')
    await query("UPDATE push_rate_limit SET window_start=-1 WHERE rate_key LIKE 'poll-wake:%'")
    return call('/wake', body)
  }
  return { call, query, context, state, requests, register, poll, due, device, addWake, resumeWake }
}

test('poll registration requires consent, validates registered context and identity, and stores ciphertext only', async t => {
  const f = await fixture(t)
  assert.equal((await f.register({ cloudPollConsent: false })).status, 403)
  assert.equal((await f.register({}, { ...f.context, baseUrl: 'https://attacker.poll.test/api' })).status, 403)
  assert.equal(f.requests.length, 0)
  f.state.userId = '18'
  assert.equal((await f.register()).status, 401)
  f.state.userId = '17'
  f.state.list = [mail('100')]
  assert.equal((await f.register()).status, 200)
  const [row] = await f.query('SELECT encrypted_token,cursor_email_id,expires_at FROM push_poll_source')
  assert.equal(row.encrypted_token.includes(SESSION), false)
  assert.equal(row.cursor_email_id, '100')
  assert.ok(row.expires_at <= Date.now() + 86400000)
  assert.equal(f.requests.at(-1).query.get('size'), '1')
  assert.equal(f.requests.at(-1).query.get('full'), '0')
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 0 }])
})

test('poll baseline skips history; ascending new messages enqueue private inbox events with durable ID timestamps', async t => {
  const f = await fixture(t)
  f.state.list = [mail('100')]
  assert.equal((await f.register()).status, 200)
  f.state.list = [mail('101'), mail('102', { unread: 1 }), mail('103', { status: 8 }), mail('104')]
  assert.equal((await f.poll()).status, 200)
  assert.deepEqual(await f.query('SELECT email_id,account_id FROM push_event ORDER BY email_id'),
    [{ email_id: '101', account_id: '0' }, { email_id: '104', account_id: '0' }])
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '104' }])
  assert.equal(f.requests.at(-1).query.get('emailId'), '100')
  assert.equal(f.requests.at(-1).query.get('timeSort'), '1')
  assert.equal(f.requests.at(-1).query.get('size'), '20')
  assert.equal(f.requests.every(r => r.authorization === SESSION), true)
})

test('poll partial enqueue failure advances only accepted prefixes; lost acknowledgement retries idempotently', async t => {
  const f = await fixture(t)
  assert.equal((await f.register()).status, 200)
  f.state.list = [mail('1', { createTime: '' }), mail('2', { createTime: '' }), mail('3')]
  await f.poll({ failAfter: '2' })
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '1' }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 2 }])
  const firstTime = await f.query("SELECT received_at FROM push_event WHERE email_id='2'")
  f.state.list = [mail('2', { createTime: '' }), mail('3')]
  await f.poll()
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '3' }])
  assert.deepEqual(await f.query("SELECT received_at FROM push_event WHERE email_id='2'"), firstTime)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_delivery'), [{ n: 3 }])
})

test('poll SAVING rows block cursor until RECEIVE; 20 item pages resume without latestEmail jumps', async t => {
  const f = await fixture(t)
  await f.register()
  f.state.list = [mail('1'), mail('2', { status: 6 }), mail('3')]
  await f.poll()
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '1' }])
  f.state.list = Array.from({ length: 20 }, (_, index) => mail(String(index + 2)))
  await f.poll()
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '21' }])
  f.state.list = [mail('22')]
  await f.poll()
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 22 }])
})

test('poll token refresh preserves cursor; old in-flight token cannot enqueue after source version changes', async t => {
  const f = await fixture(t)
  f.state.list = [mail('10')]
  await f.register()
  const gate = barrier()
  f.state.handler = async (request, url) => {
    if (url.pathname === '/api/email/list' && request.headers.get('Authorization') === SESSION) {
      await gate.hit()
      return new miniflare.Response(JSON.stringify({ code: 200, data: { list: [mail('11')] } }))
    }
  }
  const pending = f.poll()
  await gate.entered
  assert.equal((await f.register({ mailboxToken: 'synthetic-new-mailbox-session' })).status, 200)
  gate.release()
  await pending
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 0 }])
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '10' }])
  f.state.handler = null
  f.state.list = [mail('11')]
  await f.poll()
  assert.equal(f.requests.at(-1).authorization, 'synthetic-new-mailbox-session')
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 1 }])
})

test('poll 401/403 and identity changes clear credentials and enter AUTH_REQUIRED without notifications', async t => {
  const f = await fixture(t)
  await f.register()
  f.state.code = 403
  await f.poll()
  assert.deepEqual(await f.query('SELECT status,encrypted_token,token_hash FROM push_poll_source'),
    [{ status: 'AUTH_REQUIRED', encrypted_token: '', token_hash: '' }])
  assert.deepEqual(await f.query('SELECT last_error_code,failures,last_success_at FROM push_poll_source'),
    [{ last_error_code: 'AUTH_REQUIRED', failures: 1, last_success_at: 0 }])
  f.state.code = 200
  await f.register()
  f.state.userId = '18'
  await f.poll()
  assert.deepEqual(await f.query('SELECT status,encrypted_token FROM push_poll_source'), [{ status: 'AUTH_REQUIRED', encrypted_token: '' }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 0 }])
})

test('poll health records a bounded transient category and clears it after verified recovery', async t => {
  const f = await fixture(t)
  await f.register()
  f.state.status = 503
  await f.poll()
  assert.deepEqual(await f.query('SELECT status,last_error_code,failures,last_success_at FROM push_poll_source'),
    [{ status: 'ACTIVE', last_error_code: 'TEMPORARY_FAILURE', failures: 1, last_success_at: 0 }])
  f.state.status = 200
  await f.poll()
  const [row] = await f.query('SELECT status,last_error_code,failures,last_success_at FROM push_poll_source')
  assert.equal(row.status, 'ACTIVE'); assert.equal(row.last_error_code, ''); assert.equal(row.failures, 0)
  assert.ok(row.last_success_at > 0)
})

test('poll deadline starts no remote work and mail budget persists an exact resumable prefix', async t => {
  const f = await fixture(t)
  await f.register()
  f.requests.length = 0
  await f.poll({ expired: true })
  assert.equal(f.requests.length, 0)
  f.state.list = Array.from({ length: 8 }, (_, index) => mail(String(index + 1)))
  await f.poll({ mailBudget: 3 })
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '3' }])
  assert.deepEqual(await f.query('SELECT email_id FROM push_event ORDER BY email_id'),
    [{ email_id: '1' }, { email_id: '2' }, { email_id: '3' }])
  f.state.list = f.state.list.slice(3)
  await f.poll()
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '8' }])
})

test('poll revocation and base URL changes delete credentials immediately and fence in-flight responses', async t => {
  const f = await fixture(t)
  await f.register()
  const gate = barrier()
  f.state.handler = async (_request, url) => {
    if (url.pathname === '/api/email/list') {
      await gate.hit()
      return new miniflare.Response(JSON.stringify({ code: 200, data: { list: [mail('1')] } }))
    }
  }
  const pending = f.poll()
  await gate.entered
  await f.query("UPDATE push_device SET status='REVOKED' WHERE app_profile_id=?", f.context.appProfileId)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source'), [{ n: 0 }])
  gate.release()
  await pending
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 0 }])
  f.state.handler = null
  const next = { ...f.context, appProfileId: randomUUID(), deviceId: randomUUID() }
  await f.device(next)
  await f.register({}, next)
  await f.query("UPDATE mail_instance SET api_base_url='https://changed.poll.test/api' WHERE instance_id='external'")
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source'), [{ n: 0 }])
})

test('poll registration atomic guard refuses source persistence when device closes after remote preflight', async t => {
  const f = await fixture(t)
  const gate = barrier()
  f.state.registrationBarrier = gate
  const pending = f.register({}, f.context, true)
  await gate.entered
  await f.query("UPDATE push_device SET status='REVOKED' WHERE app_profile_id=?", f.context.appProfileId)
  gate.release()
  assert.equal((await pending).status, 200)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source'), [{ n: 0 }])
})

test('poll rejects redirects, oversized responses, mismatched owners, unsafe IDs and nonascending pages without cursor advance', async t => {
  const f = await fixture(t)
  await f.register()
  for (const response of [
    () => new miniflare.Response('', { status: 302, headers: { Location: 'https://attacker.poll.test' } }),
    () => new miniflare.Response(JSON.stringify({ code: 200, data: { list: [], filler: 'x'.repeat(131073) } }))
  ]) {
    f.state.handler = async (_request, url) => url.pathname === '/api/email/list' ? response() : undefined
    await f.poll()
    assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '0' }])
  }
  f.state.handler = null
  for (const list of [[mail(Number.MAX_SAFE_INTEGER + 1)], [mail('2'), mail('1')], [mail('1', { type: 1 })]]) {
    f.state.list = list
    await f.poll()
    assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '0' }])
  }
  f.state.list = [mail('1', { userId: '18' })]
  await f.poll()
  assert.deepEqual(await f.query('SELECT status,encrypted_token FROM push_poll_source'), [{ status: 'AUTH_REQUIRED', encrypted_token: '' }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 0 }])
})

test('poll exact string IDs beyond JS safe integer remain lossless; missing brief ownership fields are compatible', async t => {
  const f = await fixture(t)
  await f.register()
  f.state.list = [mail('9007199254740993')]
  await f.poll()
  assert.deepEqual(await f.query('SELECT email_id,account_id,local_user_key FROM push_event'),
    [{ email_id: '9007199254740993', account_id: '0', local_user_key: '17' }])
})

async function populateSources(f, total) {
  await f.register()
  for (let owner = 2; owner <= total; owner++) {
    const localUserKey = String(100 + owner)
    const localEmail = 'fixture-' + owner + '@poll.test'
    await f.query('INSERT INTO platform_user(platform_user_id,huawei_user_id,open_id) VALUES(?,?,?)',
      owner, 'owner-' + owner, 'open-' + owner)
    await f.query("INSERT INTO instance_binding(binding_id,platform_user_id,instance_id,local_user_key,local_email) VALUES(?,?,'external',?,?)",
      owner, owner, localUserKey, localEmail)
    const next = { ...f.context, appProfileId: randomUUID(), deviceId: randomUUID(),
      platformUserId: owner, bindingId: owner, localUserKey, localEmail }
    f.state.userId = localUserKey; f.state.email = localEmail
    await f.device(next)
    assert.equal((await f.register({ mailboxToken: SESSION + ':' + owner }, next)).status, 200)
  }
  f.state.handler = async (request, url) => {
    const owner = Number((request.headers.get('Authorization') || '').split(':').at(-1)) || 1
    const data = url.pathname.endsWith('/my/loginUserInfo') ?
      { userId: owner === 1 ? '17' : String(100 + owner), email: owner === 1 ? 'owner@poll.test' : 'fixture-' + owner + '@poll.test' }
      : { list: [] }
    return new miniflare.Response(JSON.stringify({ code: 200, data }))
  }
}

test('poll scheduler processes more than ten scopes with an eighteen-source bound and retains later work', async t => {
  const f = await fixture(t)
  await populateSources(f, 20)
  f.requests.length = 0
  await f.due()
  await Promise.all([f.call('/poll'), f.call('/poll')])
  assert.equal(f.requests.filter(row => row.path === '/api/my/loginUserInfo').length, 18)
  assert.equal(f.requests.filter(row => row.path === '/api/email/list').length, 18)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source WHERE last_success_at>0'), [{ n: 18 }])
  await f.query('UPDATE push_poll_tick SET minute=-1')
  await f.call('/poll')
  assert.equal(f.requests.filter(row => row.path === '/api/email/list').length, 20)
  await f.query('UPDATE push_device SET expires_at=0')
  await f.poll()
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source'), [{ n: 0 }])
})

test('poll AES-GCM binds ciphertext to its profile and mailbox context', async t => {
  const f = await fixture(t)
  await f.register()
  const next = { ...f.context, appProfileId: randomUUID(), deviceId: randomUUID() }
  await f.device(next)
  await f.register({}, next)
  await f.query('UPDATE push_poll_source SET encrypted_token=(SELECT encrypted_token FROM push_poll_source WHERE app_profile_id=?) WHERE app_profile_id=?',
    f.context.appProfileId, next.appProfileId)
  await f.poll()
  assert.deepEqual(await f.query('SELECT status,encrypted_token FROM push_poll_source WHERE app_profile_id=?', next.appProfileId),
    [{ status: 'AUTH_REQUIRED', encrypted_token: '' }])
})

test('poll integrates real push registration atomically with 32KiB bounded consent and mailbox-token contract', async t => {
  const f = await fixture(t)
  const body = { appProfileId: f.context.appProfileId, deviceId: f.context.deviceId, instanceId: 'external',
    enabled: true, pushToken: 'synthetic-real-push-token', showPreview: false }
  assert.equal((await f.call('/register-real', body)).status, 403)
  const largeSyntheticToken = 'synthetic-mailbox-session-' + 'x'.repeat(6000)
  const response = await f.call('/register-real', { ...body, cloudPollConsent: true, mailboxToken: largeSyntheticToken })
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.appProfileId, body.appProfileId)
  assert.equal(typeof result.unregisterToken, 'string')
  assert.deepEqual(await f.query('SELECT status,show_preview FROM push_device'), [{ status: 'ACTIVE', show_preview: 0 }])
  assert.deepEqual(await f.query('SELECT status,cursor_email_id FROM push_poll_source'), [{ status: 'ACTIVE', cursor_email_id: '0' }])
  assert.equal(f.requests.every(row => row.authorization === largeSyntheticToken), true)
})

test('poll binding and platform disable remove encrypted credentials in the same D1 mutation', async t => {
  const f = await fixture(t)
  await f.register()
  await f.query("UPDATE instance_binding SET status='DISABLED' WHERE binding_id=1")
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source'), [{ n: 0 }])
  await f.query("UPDATE instance_binding SET status='ACTIVE' WHERE binding_id=1")
  const next = { ...f.context, appProfileId: randomUUID(), deviceId: randomUUID() }
  await f.device(next)
  await f.register({}, next)
  await f.query("UPDATE platform_user SET status='DISABLED' WHERE platform_user_id=1")
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source'), [{ n: 0 }])
})

test('webhook wake polls only consented sources immediately without waiting for normal tick', async t => {
  const f = await fixture(t)
  await f.register()
  f.requests.length = 0
  f.state.list = [mail('1')]
  await f.addWake()
  assert.equal((await f.call('/wake', { instanceId: 'external' })).status, 200)
  assert.equal(f.requests.length, 2)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 1 }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 0 }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_tick'), [{ n: 0 }])
  await f.query('DELETE FROM push_poll_source')
  f.requests.length = 0
  await f.addWake()
  await f.resumeWake()
  assert.equal(f.requests.length, 0)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 0 }])
})

test('webhook wake never steals an existing source lease and retains a durable retry for busy sources', async t => {
  const f = await fixture(t)
  await f.register()
  const until = Date.now() + 60000
  await f.query("UPDATE push_poll_source SET lease_id='normal-cron-lease',lease_until=?", until)
  f.requests.length = 0
  await f.addWake()
  await f.call('/wake')
  assert.equal(f.requests.length, 0)
  assert.deepEqual(await f.query('SELECT lease_id,lease_until FROM push_poll_source'),
    [{ lease_id: 'normal-cron-lease', lease_until: until }])
  const [wake] = await f.query('SELECT next_attempt_at,lease_id FROM push_webhook_wake')
  assert.ok(wake.next_attempt_at >= until)
  assert.equal(wake.lease_id, null)
  await f.query('UPDATE push_poll_source SET lease_id=NULL,lease_until=0')
  f.state.list = [mail('1')]
  await f.resumeWake()
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 1 }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 0 }])
})

test('webhook wake drains eighteen sources in bounded batches, coalesces calls and resumes the remainder', async t => {
  const f = await fixture(t)
  await populateSources(f, 20)
  f.requests.length = 0
  await f.addWake()
  await Promise.all([f.call('/wake'), f.call('/wake')])
  assert.equal(f.requests.length, 36)
  assert.deepEqual(await f.query("SELECT COUNT(*) n FROM push_poll_source WHERE last_wake_key<>''"), [{ n: 18 }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 1 }])
  await f.resumeWake()
  assert.equal(f.requests.length, 40)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 0 }])
})

test('webhook arriving during a leased scan cannot be erased by old generation completion', async t => {
  const f = await fixture(t)
  await f.register()
  await f.addWake()
  const gate = barrier()
  f.state.handler = async (_request, url) => {
    if (url.pathname === '/api/email/list') {
      await gate.hit()
      return new miniflare.Response(JSON.stringify({ code: 200, data: { list: [mail('1')] } }))
    }
  }
  const pending = f.call('/wake')
  await gate.entered
  await f.addWake()
  gate.release()
  await pending
  assert.deepEqual(await f.query('SELECT generation,lease_id FROM push_webhook_wake'), [{ generation: 2, lease_id: null }])
  f.state.handler = null
  f.state.list = [mail('2')]
  await f.resumeWake()
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 2 }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 0 }])
})

test('webhook wake keeps full-page backlog and transient failures for cron fallback without duplicate events', async t => {
  const f = await fixture(t)
  await f.register()
  await f.addWake()
  f.state.list = Array.from({ length: 20 }, (_, index) => mail(String(index + 1)))
  await f.call('/wake')
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 1 }])
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '20' }])
  f.state.list = [mail('21')]
  await f.resumeWake({ failAfter: '21' })
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 1 }])
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '20' }])
  await f.query('UPDATE push_poll_source SET next_poll_at=0')
  await f.resumeWake()
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 21 }])
  assert.deepEqual(await f.query('SELECT cursor_email_id FROM push_poll_source'), [{ cursor_email_id: '21' }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_webhook_wake'), [{ n: 0 }])
})

test('webhook configuration revocation fences already-fetched wave results but leaves periodic polling consent intact', async t => {
  const f = await fixture(t)
  await f.register()
  await f.addWake()
  const gate = barrier()
  f.state.handler = async (_request, url) => {
    if (url.pathname === '/api/email/list') {
      await gate.hit()
      return new miniflare.Response(JSON.stringify({ code: 200, data: { list: [mail('1')] } }))
    }
  }
  const pending = f.call('/wake')
  await gate.entered
  await f.query("UPDATE push_webhook_config SET status='DISABLED',token_hash=NULL WHERE instance_id='external'")
  gate.release()
  await pending
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 0 }])
  assert.deepEqual(await f.query('SELECT status FROM push_poll_source'), [{ status: 'ACTIVE' }])
  f.state.handler = null
  f.state.list = [mail('1')]
  await f.poll()
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_event'), [{ n: 1 }])
})
