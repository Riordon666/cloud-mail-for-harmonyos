import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import * as miniflare from 'miniflare'

// Real workerd and migration SQL, no production resources and no remote email
// access. The only outbound URL is a synthetic test race-condition barrier.
const compiled = await build({ stdin: { contents: `
  import {acceptWebhook,getWebhookConfiguration,rotateWebhookConfiguration,disableWebhookConfiguration} from './src/push-webhook.ts';
  export default { async fetch(request,env) {
    const url=new URL(request.url);
    if(url.pathname==='/fixture') {
      const body=await request.json();
      if(body.migrations){for(const sql of body.migrations)await env.DB.exec(sql);return Response.json({ok:true});}
      return Response.json(await env.DB.prepare(body.sql).bind(...(body.args||[])).all());
    }
    if(request.headers.get('X-Pause-Webhook-Read')==='1') {
      const db=env.DB;
      env={...env,DB:{batch:values=>db.batch(values),prepare(sql){
        if(!sql.includes('WHERE c.token_hash=?'))return db.prepare(sql);
        return {bind(...values){const stmt=db.prepare(sql).bind(...values);return {async first(){
          const result=await stmt.first();await (await fetch('https://barrier.webhook.test/read')).body?.cancel();return result;
        }}}};
      }}};
    }
    try {
      const path=url.pathname.split('/');
      let data;
      if(path[1]==='admin') {
        const user=Number(request.headers.get('X-Synthetic-User')||0);
        const id=decodeURIComponent(path[2]||'');
        if(request.method==='GET')data=await getWebhookConfiguration(env,user,id);
        else if(request.method==='POST')data=await rotateWebhookConfiguration(env,user,id);
        else if(request.method==='DELETE')data=await disableWebhookConfiguration(env,user,id);
        else return new Response(null,{status:405});
      } else data=await acceptWebhook(request,env,path[4]===undefined?undefined:decodeURIComponent(path[4]));
      return Response.json({code:200,data},{headers:{'Cache-Control':'no-store'}});
    } catch(error){return Response.json({code:error.status||500,message:error.message},{status:error.status||500});}
  }};`, resolveDir: fileURLToPath(new URL('..', import.meta.url)), sourcefile: 'webhook-runtime.mjs' },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false })
const migrationDir = new URL('../migrations/', import.meta.url)
const migrations = readdirSync(migrationDir).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFileSync(new URL(name, migrationDir), 'utf8').replace(/^\s*--.*$/gm, '').replace(/\r?\n/g, ' '))

async function fixture(t) {
  let onRead = async () => {}
  const options = { name: 'webhook-runtime', modules: true, script: compiled.outputFiles[0].text,
    compatibilityDate: '2026-08-20', cf: false, unsafeRegisterWorker: false, d1Databases: { DB: randomUUID() },
    outboundService: async request => {
      assert.equal(request.url, 'https://barrier.webhook.test/read', 'Webhook ingress must not contact mail services')
      await onRead()
      return new miniflare.Response('{}')
    } }
  const mf = new miniflare.Miniflare(typeof miniflare.convertV4MiniflareOptions === 'function'
    ? { ...miniflare.convertV4MiniflareOptions(options), telemetry: { enabled: false } } : options)
  t.after(() => mf.dispose())
  const origin = 'https://control.webhook.test'
  const query = async (sql, ...args) => {
    const response = await mf.dispatchFetch(origin + '/fixture', { method: 'POST', body: JSON.stringify({ sql, args }) })
    assert.equal(response.status, 200)
    return (await response.json()).results
  }
  const setup = await mf.dispatchFetch(origin + '/fixture', { method: 'POST', body: JSON.stringify({ migrations }) })
  assert.equal(setup.status, 200)
  await query(`INSERT INTO platform_user(platform_user_id,huawei_user_id,open_id,platform_role,status)
    VALUES(1,'admin','admin','SUPER_ADMIN','ACTIVE'),(2,'member','member','MEMBER','ACTIVE'),
      (3,'disabled','disabled','SUPER_ADMIN','DISABLED')`)
  for (const id of ['one', 'two']) await query(`INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by)
    VALUES(?,?,?,?,1)`, id, id, `https://${id}.webhook.test/api`, `${id}.webhook.test`)
  const admin = (method, id = 'one', user = 1) => mf.dispatchFetch(origin + '/admin/' + encodeURIComponent(id),
    { method, headers: { 'X-Synthetic-User': String(user) } })
  const rotate = async (id = 'one') => {
    const response = await admin('POST', id)
    assert.equal(response.status, 200)
    return (await response.json()).data
  }
  const send = (secret = '', { id, method = 'POST', body = 'not JSON', headers = {} } = {}) =>
    mf.dispatchFetch(origin + '/v1/push/webhook' + (id === undefined ? '' : '/' + encodeURIComponent(id)),
      { method, headers: { Authorization: secret, ...headers }, ...(method === 'GET' ? {} : { body }) })
  return { query, admin, rotate, send, pause(callback) { onRead = callback } }
}

test('webhook configuration requires active platform super administrator, not instance membership', async t => {
  const f = await fixture(t)
  for (const user of [0, 2, 3, 999]) for (const method of ['GET', 'POST', 'DELETE']) {
    assert.equal((await f.admin(method, 'one', user)).status, 403)
  }
  assert.equal((await f.admin('POST', 'missing')).status, 404)
  assert.equal((await f.admin('POST', '../one')).status, 400)
  assert.deepEqual(await f.query('SELECT instance_id FROM push_webhook_config'), [])
})

test('webhook key is random 32 bytes, stored only as unique hash, and disclosed only by rotation', async t => {
  const f = await fixture(t)
  const before = (await (await f.admin('GET')).json()).data
  assert.equal(before.enabled, false)
  assert.equal(before.status, 'UNCONFIGURED')
  const one = await f.rotate()
  const two = await f.rotate('two')
  assert.match(one.secret, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(Buffer.from(one.secret, 'base64url').length, 32)
  assert.notEqual(one.secret, two.secret)
  assert.equal(one.webhookPath, '/v1/push/webhook')
  assert.equal(one.authorizationHeader, 'Authorization')
  const statusResponse = await f.admin('GET')
  assert.equal(statusResponse.headers.get('Cache-Control'), 'no-store')
  const status = (await statusResponse.json()).data
  assert.equal('secret' in status, false)
  assert.equal('token_hash' in status, false)
  assert.equal(status.enabled, true)
  const stored = JSON.stringify(await f.query('SELECT * FROM push_webhook_config'))
  const audit = JSON.stringify(await f.query('SELECT * FROM platform_audit_log'))
  for (const value of [one.secret, two.secret]) {
    assert.equal(stored.includes(value), false)
    assert.equal(audit.includes(value), false)
  }
  assert.deepEqual(await f.query('SELECT action,detail FROM platform_audit_log'),
    [{ action: 'PUSH_WEBHOOK_ROTATE', detail: '' }, { action: 'PUSH_WEBHOOK_ROTATE', detail: '' }])
})

test('webhook health retains first pending time across bursts and reports aggregate backlog without credentials', async t => {
  const f = await fixture(t)
  const config = await f.rotate()
  await f.send(config.secret)
  const first = (await (await f.admin('GET')).json()).data
  assert.ok(first.waitingSince > 0)
  await f.send(config.secret)
  const next = (await (await f.admin('GET')).json()).data
  assert.equal(next.waitingSince, first.waitingSince)
  assert.equal(next.authorizationRequired, 0); assert.equal(next.pendingSources, 0)
  assert.equal('secret' in next, false)
  assert.equal(JSON.stringify(next).includes(config.secret), false)
  const now = Date.now()
  await f.query("INSERT INTO instance_binding(binding_id,platform_user_id,instance_id,local_user_key,local_email) VALUES(1,1,'one','17','fixture@webhook.test')")
  const profile = randomUUID(), device = randomUUID()
  await f.query(`INSERT INTO push_device(app_profile_id,device_id,platform_user_id,binding_id,local_user_key,local_email,
    push_token,token_hash,revoke_hash,status,created_at,updated_at,expires_at)
    VALUES(?,?,1,1,'17','fixture@webhook.test','synthetic-token','synthetic-hash','synthetic-revoke','ACTIVE',?,?,?)`,
    profile, device, now, now, now + 86400000)
  await f.query(`INSERT INTO push_poll_source(app_profile_id,binding_id,instance_id,platform_user_id,device_id,
    local_user_key,local_email,base_url,encrypted_token,token_hash,source_version,cursor_email_id,status,
    expires_at,next_poll_at,created_at,updated_at,last_success_at)
    VALUES(?,1,'one',1,?,'17','fixture@webhook.test','https://one.webhook.test/api','ciphertext','hash','version','0','ACTIVE',?,?,?,?,?)`,
    profile, device, now + 86400000, now + 60000, now, now, now)
  let data = (await (await f.admin('GET')).json()).data
  assert.equal(data.pendingSources, 1); assert.equal(data.lastSuccessAt, now)
  await f.query('DELETE FROM push_webhook_wake')
  data = (await (await f.admin('GET')).json()).data
  assert.equal(data.pendingSources, 0); assert.equal(data.lastSuccessAt, now); assert.equal(data.waitingSince, 0)
  await f.query("UPDATE push_poll_source SET status='AUTH_REQUIRED',encrypted_token='',token_hash=''")
  data = (await (await f.admin('GET')).json()).data
  assert.equal(data.authorizationRequired, 1); assert.equal(data.pendingSources, 0); assert.equal(data.nextRetryAt, 0)
})

test('fixed webhook URL identifies the instance by raw key and optional path cannot cross instances', async t => {
  const f = await fixture(t)
  const one = await f.rotate()
  await f.rotate('two')
  for (const invalid of ['', 'Bearer ' + one.secret, 'a'.repeat(43), one.secret + 'x']) {
    assert.equal((await f.send(invalid)).status, 401)
  }
  assert.equal((await f.send(one.secret, { id: 'two' })).status, 401)
  assert.equal((await f.send(one.secret, { method: 'GET' })).status, 405)
  assert.equal((await f.send(one.secret, { id: 'one' })).status, 200)
  const result = await f.send(one.secret)
  assert.deepEqual((await result.json()).data, { accepted: true, instanceId: 'one' })
  assert.deepEqual(await f.query('SELECT instance_id,generation FROM push_webhook_wake'), [{ instance_id: 'one', generation: 2 }])
})

test('webhook ignores invalid JSON, extracted codes and large message bodies without creating a push event', async t => {
  const f = await fixture(t)
  const key = await f.rotate()
  for (const body of ['{broken JSON', JSON.stringify({ emailId: 88, localUserId: 'foreign-owner', code: '123456',
    text: 'BODY_DO_NOT_STORE', content: '<html>BODY_DO_NOT_STORE</html>', subject: 'SUBJECT_DO_NOT_STORE' }),
    'BODY_DO_NOT_STORE'.repeat(131072)]) {
    assert.equal((await f.send(key.secret, { body })).status, 200)
  }
  assert.deepEqual(await f.query('SELECT event_id FROM push_event'), [])
  assert.deepEqual(await f.query('SELECT app_profile_id FROM push_poll_source'), [])
  const storage = JSON.stringify(await f.query('SELECT * FROM push_webhook_wake'))
  assert.equal(storage.includes('BODY_DO_NOT_STORE'), false)
  assert.equal(storage.includes('SUBJECT_DO_NOT_STORE'), false)
  assert.equal(storage.includes('123456'), false)
})

test('repeated and concurrent webhooks coalesce durably without stealing an in-progress wake lease', async t => {
  const f = await fixture(t)
  const key = await f.rotate()
  await f.send(key.secret)
  const first = (await f.query('SELECT * FROM push_webhook_wake'))[0]
  await f.query("UPDATE push_webhook_wake SET lease_id='active-lease',lease_until=?", Date.now() + 45000)
  const replies = await Promise.all(Array.from({ length: 12 }, () => f.send(key.secret)))
  assert.ok(replies.every(response => response.status === 200))
  const rows = await f.query('SELECT * FROM push_webhook_wake')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].wake_id, first.wake_id)
  assert.equal(rows[0].generation, 13)
  assert.ok(rows[0].requested_at > first.requested_at)
  assert.equal(rows[0].lease_id, 'active-lease')
  assert.ok(rows[0].lease_until > Date.now())
  await f.query('DELETE FROM push_webhook_wake')
  await f.send(key.secret)
  assert.notEqual((await f.query('SELECT wake_id FROM push_webhook_wake'))[0].wake_id, first.wake_id)
})

test('key rotation and disabling invalidate old credentials and clear pending wakes', async t => {
  const f = await fixture(t)
  const old = await f.rotate()
  await f.send(old.secret)
  const current = await f.rotate()
  assert.notEqual(old.secret, current.secret)
  assert.deepEqual(await f.query('SELECT * FROM push_webhook_wake'), [])
  assert.equal((await f.send(old.secret)).status, 401)
  assert.equal((await f.send(current.secret)).status, 200)
  const disabled = (await (await f.admin('DELETE')).json()).data
  assert.equal(disabled.enabled, false)
  assert.equal('secret' in disabled, false)
  assert.equal((await f.send(current.secret)).status, 401)
  assert.deepEqual(await f.query('SELECT token_hash,status FROM push_webhook_config'), [{ token_hash: null, status: 'DISABLED' }])
  assert.deepEqual(await f.query('SELECT * FROM push_webhook_wake'), [])
  await f.rotate('two')
  assert.equal((await f.admin('DELETE', 'two')).status, 200) // Multiple NULL hashes must not collide.
})

test('disabled or relocated instance cannot keep a credential, including after re-enabling', async t => {
  const f = await fixture(t)
  let key = await f.rotate()
  await f.send(key.secret)
  await f.query("UPDATE mail_instance SET status='DISABLED' WHERE instance_id='one'")
  assert.equal((await f.admin('POST')).status, 409)
  assert.equal((await f.send(key.secret)).status, 401)
  await f.query("UPDATE mail_instance SET status='ACTIVE' WHERE instance_id='one'")
  assert.equal((await f.send(key.secret)).status, 401)
  key = await f.rotate()
  await f.send(key.secret)
  await f.query("UPDATE mail_instance SET api_base_url='https://replacement.webhook.test/api' WHERE instance_id='one'")
  assert.equal((await f.send(key.secret)).status, 401)
  assert.deepEqual(await f.query('SELECT * FROM push_webhook_wake'), [])
  assert.equal((await (await f.admin('GET')).json()).data.enabled, false)
})

test('authenticated rate limit is bounded per instance and invalid secrets cannot exhaust another instance quota', async t => {
  const f = await fixture(t)
  const key = await f.rotate()
  await f.send(key.secret)
  await f.query('UPDATE push_webhook_rate SET hits=60')
  assert.equal((await f.send(key.secret)).status, 429)
  assert.equal((await f.send('z'.repeat(43))).status, 401)
  assert.deepEqual(await f.query('SELECT instance_id,hits FROM push_webhook_rate'), [{ instance_id: 'one', hits: 60 }])
  await f.query('UPDATE push_webhook_rate SET window_start=window_start-1')
  assert.equal((await f.send(key.secret)).status, 200)
  const other = await f.rotate('two')
  assert.equal((await f.send(other.secret)).status, 200)
  assert.deepEqual(await f.query('SELECT hits FROM push_webhook_rate ORDER BY instance_id'), [{ hits: 1 }, { hits: 1 }])
})

test('revocation between credential read and wake write cannot resurrect an authorized wake', async t => {
  const f = await fixture(t)
  const key = await f.rotate()
  let read
  const ready = new Promise(resolve => { read = resolve })
  let release
  const resumed = new Promise(resolve => { release = resolve })
  f.pause(async () => { read(); await resumed })
  const incoming = f.send(key.secret, { headers: { 'X-Pause-Webhook-Read': '1' } })
  await ready
  try { assert.equal((await f.admin('DELETE')).status, 200) }
  finally { release() }
  assert.equal((await incoming).status, 401)
  assert.deepEqual(await f.query('SELECT * FROM push_webhook_wake'), [])
})
