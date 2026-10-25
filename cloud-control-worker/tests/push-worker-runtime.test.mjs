import assert from 'node:assert/strict'
import { createHash, createHmac, generateKeyPairSync, randomUUID, verify, constants } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as miniflare from 'miniflare'

// Synthetic in-memory keys only. All workerd outbound traffic is intercepted;
// these tests cannot contact Huawei, the live DB or an actual mailbox.
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const account = JSON.stringify({ project_id: '101653523864578710', key_id: 'synthetic-key', sub_account: 'synthetic-issuer',
  private_key: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }) })
const SECRET = 'synthetic-platform-jwt-secret-for-runtime-tests'
const EVENT_SECRET = 'synthetic-separate-push-event-secret-for-tests'
const CONTROL = 'https://control.push.test'
const bundle = await build({ stdin: { contents: `import worker from './src/index.ts';
  import {enqueueMailPushEvent} from './src/push.ts';
  export default { async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/__fixture') {
      const body = await request.json();
      if(body.migrations) { for (const sql of body.migrations) await env.DB.exec(sql); return Response.json({ok:true}); }
      return Response.json(await env.DB.prepare(body.query).bind(...(body.args||[])).all());
    }
    if(path === '/__drain') { await worker.scheduled({},env); return Response.json({ok:true}); }
    if(path === '/__enqueue') { const body=await request.json();
      try { return Response.json(await enqueueMailPushEvent(env,body.event,body.instanceId,Date.now(),body.guard)); }
      catch(error) { return Response.json({error:'rejected'},{status:error.status||500}); } }
    // Test-only scheduling barrier after the real D1 preflight read. The actual
    // production handler and every SQL statement still execute in workerd.
    if(request.headers.get('X-Test-Pause-Profile-Read') === '1' || request.headers.get('X-Test-Pause-Poll-Read') === '1') {
      const database = env.DB;
      const pausedSql = request.headers.get('X-Test-Pause-Poll-Read') === '1'
        ? 'SELECT * FROM push_poll_source WHERE app_profile_id=?' : 'SELECT * FROM push_device WHERE app_profile_id=?';
      const paused = {
        prepare(sql) {
          if(sql !== pausedSql) return database.prepare(sql);
          return { bind(...values) {
            const statement = database.prepare(sql).bind(...values);
            return { async first() {
              const row = await statement.first();
              const gate = await fetch('https://fixture.push.test/profile-read', { method: 'POST',
                body: JSON.stringify({ observedStatus: row?.status }) });
              await gate.body?.cancel();
              return row;
            }};
          }};
        },
        batch(statements) { return database.batch(statements); }
      };
      return worker.fetch(request,{...env,DB:paused});
    }
    return worker.fetch(request,env);
  }};`, resolveDir: fileURLToPath(new URL('..', import.meta.url)), sourcefile: 'push-runtime.mjs' },
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false })
const migrationDir = new URL('../migrations/', import.meta.url)
const migrations = readdirSync(migrationDir).filter(name => name.endsWith('.sql')).sort()
  .map(name => readFileSync(new URL(name, migrationDir), 'utf8').replace(/^\s*--.*$/gm, '').replace(/\r?\n/g, ' '))
function session(id = 1) {
  const input = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url') + '.' +
    Buffer.from(JSON.stringify({ sub: id, huaweiUserId: 'synthetic-' + id, role: 'MEMBER',
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  return 'Bearer ' + input + '.' + createHmac('sha256', SECRET).update(input).digest('base64url')
}
function registration(overrides = {}) {
  return { deviceId: randomUUID(), appProfileId: randomUUID(), pushToken: 'synthetic-token-' + randomUUID(),
    enabled: true, ...overrides }
}
function legacyRevokeHash(device) {
  const proof = createHmac('sha256', SECRET).update('push-revoke-v1\n' + device.deviceId + '\n' + device.appProfileId).digest('base64url')
  return createHash('sha256').update(proof).digest('base64url')
}
function mail(id = '101', overrides = {}) {
  return { eventId: 'mail:' + id, emailId: id, accountId: '57', localUserId: '17', receivedAt: Date.now(), ...overrides }
}
async function fixture(t, respond = () => ({ code: '80000000' }), legacyDevice) {
  const calls = []
  let profileReadBarrier = null
  const options = { name: 'push-runtime', modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-08-20', cf: false, unsafeRegisterWorker: false, d1Databases: { DB: randomUUID() },
    bindings: { PLATFORM_JWT_SECRET: SECRET, PUSH_EVENT_SECRET: EVENT_SECRET, HUAWEI_PUSH_SERVICE_ACCOUNT: account,
      PUSH_POLL_KEY: Buffer.alloc(32, 7).toString('base64'),
      ALLOWED_ORIGINS: '', ANCHOR_INSTANCE_API_BASE_URL: 'https://anchor.push.test/api', SUPER_ADMIN_HUAWEI_IDS: '' },
    outboundService: async request => {
      if (request.url === 'https://fixture.push.test/profile-read') {
        assert.ok(profileReadBarrier, 'Test must install the profile-read barrier')
        await profileReadBarrier(await request.json())
        return new miniflare.Response('{}')
      }
      if (/^external(?:-\d+)?\.push\.test$/.test(new URL(request.url).hostname)) {
        const data = new URL(request.url).pathname.endsWith('/my/loginUserInfo')
          ? { userId: '17', email: 'external@push.test' } : { list: [] }
        return new miniflare.Response(JSON.stringify({ code: 200, data }), { headers: { 'Content-Type': 'application/json' } })
      }
      assert.equal(request.url, 'https://push-api.cloud.huawei.com/v3/101653523864578710/messages:send')
      assert.equal(request.headers.get('push-type'), '0')
      const jwt = request.headers.get('Authorization').slice(7).split('.')
      assert.deepEqual(JSON.parse(Buffer.from(jwt[0], 'base64url')), { kid: 'synthetic-key', typ: 'JWT', alg: 'PS256' })
      const claims = JSON.parse(Buffer.from(jwt[1], 'base64url'))
      assert.equal(claims.aud, 'https://oauth-login.cloud.huawei.com/oauth2/v3/token')
      assert.equal(claims.exp - claims.iat, 3600)
      assert.equal(verify('sha256', Buffer.from(jwt[0] + '.' + jwt[1]),
        { key: keys.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(jwt[2], 'base64url')), true)
      const body = await request.json()
      calls.push(body)
      const result = await respond(body)
      return new miniflare.Response(JSON.stringify(result.body || result), { status: result.status || 200,
        headers: { 'Content-Type': 'application/json', ...(result.headers || {}) } })
    } }
  const mf = new miniflare.Miniflare(typeof miniflare.convertV4MiniflareOptions === 'function'
    ? { ...miniflare.convertV4MiniflareOptions(options), telemetry: { enabled: false } } : options)
  t.after(() => mf.dispose())
  const query = async (query, ...args) => {
    const response = await mf.dispatchFetch(CONTROL + '/__fixture', { method: 'POST', body: JSON.stringify({ query, args }) })
    assert.equal(response.status, 200)
    return (await response.json()).results
  }
  const setup = await mf.dispatchFetch(CONTROL + '/__fixture', { method: 'POST',
    body: JSON.stringify({ migrations: legacyDevice ? migrations.slice(0, -1) : migrations }) })
  assert.equal(setup.status, 200)
  await query("INSERT INTO platform_user(platform_user_id,huawei_user_id,open_id) VALUES(1,'synthetic-1','open-1'),(2,'synthetic-2','open-2')")
  await query("INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by) VALUES('riordon-cloud-mail','Anchor','https://anchor.push.test/api','anchor.push.test',1)")
  await query("INSERT INTO instance_binding(platform_user_id,instance_id,local_user_key,local_email) VALUES(1,'riordon-cloud-mail','17','owner@push.test'),(2,'riordon-cloud-mail','18','other@push.test')")
  if (legacyDevice) {
    const now = Date.now()
    await query(`INSERT INTO push_device(app_profile_id,device_id,platform_user_id,binding_id,local_user_key,local_email,
      push_token,token_hash,revoke_hash,status,created_at,updated_at,expires_at)
      VALUES(?,?,1,1,'17','owner@push.test',?,'old-hash',?,'ACTIVE',?,?,?)`,
      legacyDevice.appProfileId, legacyDevice.deviceId, legacyDevice.pushToken, legacyRevokeHash(legacyDevice), now, now, now + 86400000)
    const upgraded = await mf.dispatchFetch(CONTROL + '/__fixture', { method: 'POST',
      body: JSON.stringify({ migrations: migrations.slice(-1) }) })
    assert.equal(upgraded.status, 200)
  }
  const call = (path, body, authorization = session(), extraHeaders = {}) => mf.dispatchFetch(CONTROL + path,
    { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization, ...extraHeaders }, body: JSON.stringify(body) })
  return { calls, query, call, drain: () => mf.dispatchFetch(CONTROL + '/__drain'),
    status: (device, authorization = session()) => mf.dispatchFetch(CONTROL + '/v1/push/status?deviceId=' +
      device.deviceId + '&appProfileId=' + device.appProfileId, { headers: { Authorization: authorization } }),
    enqueue: (event,instanceId,guard) => call('/__enqueue',{event,instanceId,guard}),
    pauseProfileRead(callback) { profileReadBarrier = callback },
    register: body => call('/v1/push/devices', body),
    event: body => call('/v1/push/events', body, 'Bearer ' + EVENT_SECRET) }
}

async function addExternal(f) {
  await f.query("INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by) VALUES('external','External','https://external.push.test/api','external.push.test',1)")
  await f.query("INSERT INTO instance_binding(platform_user_id,instance_id,local_user_key,local_email) VALUES(1,'external','17','external@push.test')")
}

test('migration preserves an existing legacy subscription and its old-client heartbeat', async t => {
  const device = registration()
  const f = await fixture(t, undefined, device)
  assert.deepEqual(await f.query('SELECT app_profile_id,push_token,multi_mailbox,last_success_at FROM push_device'),
    [{ app_profile_id: device.appProfileId, push_token: device.pushToken, multi_mailbox: 0, last_success_at: 0 }])
  assert.equal((await f.register(device)).status, 200)
  assert.equal((await (await f.status(device)).json()).data.state, 'ACTIVE')
})

test('client-prepared revoke proof survives a lost registration response and cannot be replaced by a heartbeat', async t => {
  const f = await fixture(t)
  const device = registration({ unregisterToken: randomUUID() + randomUUID().slice(0, 7) })
  const response = await f.register(device)
  assert.equal(response.status, 200)
  await response.body.cancel() // The client never learns anything from the registration response.
  const before = await f.query('SELECT revoke_hash,updated_at FROM push_device')
  assert.equal(before[0].revoke_hash, createHash('sha256').update(device.unregisterToken).digest('base64url'))
  assert.equal((await f.register({ ...device, unregisterToken: randomUUID() })).status, 409)
  const { unregisterToken, ...omitted } = device
  assert.equal((await f.register(omitted)).status, 409)
  assert.deepEqual(await f.query('SELECT revoke_hash,updated_at FROM push_device'), before)
  assert.equal((await f.register(device)).status, 200)
  assert.equal((await f.call('/v1/push/devices/revoke', { deviceId: device.deviceId,
    appProfileId: device.appProfileId, unregisterToken }, '')).status, 200)
  assert.deepEqual(await f.query('SELECT status,push_token FROM push_device'), [{ status: 'REVOKED', push_token: '' }])
})

test('a revoke before registration blocks only its exact proof and expires under bounded maintenance', async t => {
  const f = await fixture(t)
  const device = registration({ unregisterToken: randomUUID() })
  const proof = { deviceId: device.deviceId, appProfileId: device.appProfileId, unregisterToken: device.unregisterToken }
  assert.equal((await f.call('/v1/push/devices/revoke', { ...proof, unregisterToken: randomUUID() }, '')).status, 200)
  assert.equal((await f.register(device)).status, 200) // A guessed secret cannot poison the real profile.
  const pending = registration({ unregisterToken: randomUUID() })
  assert.equal((await f.call('/v1/push/devices/revoke', { deviceId: pending.deviceId,
    appProfileId: pending.appProfileId, unregisterToken: pending.unregisterToken }, '')).status, 200)
  assert.equal((await f.register(pending)).status, 409)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_device'), [{ n: 1 }])
  assert.equal(JSON.stringify(await f.query('SELECT * FROM push_registration_revocation')).includes(pending.unregisterToken), false)
  await f.query('UPDATE push_registration_revocation SET expires_at=1')
  await f.drain()
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_registration_revocation'), [{ n: 0 }])
  assert.equal((await f.register(pending)).status, 200)
})

test('revoke while first external registration validates its mailbox prevents a late device or credential commit', async t => {
  const f = await fixture(t); await addExternal(f)
  const device = registration({ instanceId: 'external', cloudPollConsent: true,
    mailboxToken: 'synthetic-session', unregisterToken: randomUUID() })
  let announceRead, releaseRead
  const read = new Promise(resolve => { announceRead = resolve })
  const resume = new Promise(resolve => { releaseRead = resolve })
  f.pauseProfileRead(async () => { announceRead(); await resume })
  const pending = f.call('/v1/push/devices', device, session(), { 'X-Test-Pause-Poll-Read': '1' })
  await read
  try {
    assert.equal((await f.call('/v1/push/devices/revoke', { deviceId: device.deviceId,
      appProfileId: device.appProfileId, unregisterToken: device.unregisterToken }, '')).status, 200)
  } finally { releaseRead() }
  assert.equal((await pending).status, 409)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_device'), [{ n: 0 }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source'), [{ n: 0 }])
})

test('concurrent registration enforces ten profiles without retiring unrelated subscriptions or storing denied credentials', async t => {
  const f = await fixture(t)
  const anchor = registration({ multiMailbox: true })
  await f.register(anchor)
  const devices = []
  for (let index = 1; index <= 10; index++) {
    const id = 'external-' + index
    await f.query('INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by) VALUES(?,?,?,?,1)',
      id, id, 'https://' + id + '.push.test/api', id + '.push.test')
    await f.query("INSERT INTO instance_binding(platform_user_id,instance_id,local_user_key,local_email) VALUES(1,?,'17','external@push.test')", id)
    devices.push({ ...anchor, appProfileId: randomUUID(), instanceId: id, cloudPollConsent: true, mailboxToken: 'synthetic-session' })
  }
  for (const device of devices.slice(0, 8)) assert.equal((await f.register(device)).status, 200)
  const results = await Promise.all(devices.slice(8).map(device => f.register(device)))
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409])
  assert.deepEqual(await f.query("SELECT COUNT(*) n FROM push_device WHERE status='ACTIVE'"), [{ n: 10 }])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_poll_source'), [{ n: 9 }])
  assert.equal((await (await f.status(anchor)).json()).data.state, 'ACTIVE')
})

test('an in-flight new mailbox registration cannot rotate a shared device token backwards', async t => {
  const f = await fixture(t); await addExternal(f)
  const anchor = registration({ multiMailbox: true })
  await f.register(anchor)
  const external = { ...anchor, appProfileId: randomUUID(), instanceId: 'external',
    cloudPollConsent: true, mailboxToken: 'synthetic-session' }
  let announceRead, releaseRead
  const read = new Promise(resolve => { announceRead = resolve })
  const resume = new Promise(resolve => { releaseRead = resolve })
  f.pauseProfileRead(async () => { announceRead(); await resume })
  const pending = f.call('/v1/push/devices', external, session(), { 'X-Test-Pause-Poll-Read': '1' })
  await read
  const rotated = { ...anchor, pushToken: 'new-token-' + randomUUID() }
  try { assert.equal((await f.register(rotated)).status, 200) } finally { releaseRead() }
  assert.equal((await pending).status, 409)
  assert.deepEqual(await f.query("SELECT push_token FROM push_device WHERE status='ACTIVE'"), [{ push_token: rotated.pushToken }])
  assert.deepEqual(await f.query('SELECT * FROM push_poll_source'), [])
  assert.equal((await f.register({ ...external, pushToken: rotated.pushToken })).status, 200)
})

test('multi-mailbox profiles share one device token, revoke independently, and legacy registration still replaces them', async t => {
  const f = await fixture(t); await addExternal(f)
  const anchor = registration({ multiMailbox: true })
  const external = { ...anchor, appProfileId: randomUUID(), instanceId: 'external',
    cloudPollConsent: true, mailboxToken: 'synthetic-external-session' }
  assert.equal((await f.register(anchor)).status, 200)
  assert.equal((await f.register(external)).status, 200)
  assert.deepEqual(await f.query("SELECT COUNT(*) n FROM push_device WHERE status='ACTIVE'"), [{ n: 2 }])
  const rotated = { ...anchor, pushToken: 'rotated-' + randomUUID() }
  assert.equal((await f.register(rotated)).status, 200)
  assert.deepEqual(await f.query("SELECT DISTINCT push_token FROM push_device WHERE status='ACTIVE'"), [{ push_token: rotated.pushToken }])
  assert.equal((await f.call('/v1/push/devices/unregister', external)).status, 400)
  assert.equal((await f.call('/v1/push/devices/unregister', { deviceId: external.deviceId, appProfileId: external.appProfileId })).status, 200)
  assert.equal((await (await f.status(anchor)).json()).data.state, 'ACTIVE')
  const next = { ...external, appProfileId: randomUUID(), pushToken: rotated.pushToken }
  assert.equal((await f.register(next)).status, 200)
  const legacy = registration({ deviceId: anchor.deviceId, pushToken: rotated.pushToken })
  assert.equal((await f.register(legacy)).status, 200)
  assert.deepEqual(await f.query("SELECT app_profile_id FROM push_device WHERE status='ACTIVE'"), [{ app_profile_id: legacy.appProfileId }])
})

test('concurrent multi-mailbox registrations keep both bindings and reject cross-owner/device token claims', async t => {
  const f = await fixture(t); await addExternal(f)
  const anchor = registration({ multiMailbox: true })
  const external = { ...anchor, appProfileId: randomUUID(), instanceId: 'external', cloudPollConsent: true,
    mailboxToken: 'synthetic-external-session' }
  const replies = await Promise.all([f.register(anchor), f.register(external)])
  assert.deepEqual(replies.map(response => response.status), [200, 200])
  const foreignDevice = registration({ pushToken: anchor.pushToken, multiMailbox: true })
  assert.equal((await f.register(foreignDevice)).status, 409)
  assert.equal((await f.call('/v1/push/devices', { ...foreignDevice, deviceId: anchor.deviceId }, session(2))).status, 409)
  const another = { ...external, appProfileId: randomUUID() }
  assert.equal((await f.register(another)).status, 200)
  assert.equal((await (await f.status(external)).json()).data.state, 'REVOKED')
  assert.equal((await (await f.status(anchor)).json()).data.state, 'ACTIVE')
})

test('push status reveals only exact owner/device/profile health and observes auth-required, expiry and delivery', async t => {
  const f = await fixture(t); await addExternal(f)
  const anchor = registration({ multiMailbox: true })
  assert.equal((await f.register(anchor)).status, 200)
  assert.equal((await f.status(anchor, '')).status, 401)
  for (const [candidate, auth] of [[anchor, session(2)], [{ ...anchor, deviceId: randomUUID() }, session()],
    [{ ...anchor, appProfileId: randomUUID() }, session()]]) {
    const response = await f.status(candidate, auth)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.state, 'NOT_FOUND')
  }
  await f.event(mail('123456'))
  let data = (await (await f.status(anchor)).json()).data
  assert.equal(data.pendingDeliveries, 1)
  assert.equal(data.mode, 'direct')
  await f.drain()
  data = (await (await f.status(anchor)).json()).data
  assert.equal(data.pendingDeliveries, 0)
  assert.ok(data.lastSuccessAt > 0)
  const external = { ...anchor, appProfileId: randomUUID(), instanceId: 'external', cloudPollConsent: true,
    mailboxToken: 'synthetic-external-session' }
  await f.register(external)
  await f.query('UPDATE push_poll_source SET last_success_at=100')
  await f.query('UPDATE push_device SET last_success_at=200 WHERE app_profile_id=?', external.appProfileId)
  assert.equal((await (await f.status(external)).json()).data.lastSuccessAt, 100)
  await f.query("UPDATE push_poll_source SET status='AUTH_REQUIRED',encrypted_token='',token_hash='',failures=2,last_error_code='AUTH_REQUIRED'")
  data = (await (await f.status(external)).json()).data
  assert.equal(data.state, 'AUTH_REQUIRED')
  assert.equal(data.mode, 'poll')
  assert.equal(data.failures, 2)
  assert.equal(data.nextRetryAt, 0)
  assert.deepEqual(Object.keys(data).sort(), ['state','mode','lastSuccessAt','nextRetryAt','failures','pendingDeliveries','checkedAt'].sort())
  assert.equal(JSON.stringify(data).includes('session'), false)
  await f.query(`INSERT INTO push_webhook_config(instance_id,api_base_url,token_hash,status,created_by,updated_by,created_at,updated_at)
    VALUES('external','https://external.push.test/api','fixture-webhook-key','ACTIVE',1,1,1,1)`)
  assert.equal((await (await f.status(external)).json()).data.mode, 'webhook')
  await f.query('UPDATE push_device SET expires_at=1 WHERE app_profile_id=?', external.appProfileId)
  assert.equal((await (await f.status(external)).json()).data.state, 'EXPIRED')
})

test('workerd push authenticates routes, bounds JSON and refuses user-controlled ownership', async t => {
  const f = await fixture(t)
  assert.equal((await f.call('/v1/push/devices', registration(), '')).status, 401)
  assert.equal((await f.call('/v1/push/events', mail(), session())).status, 401)
  assert.equal((await f.register({ ...registration(), platformUserId: 2 })).status, 400)
  assert.equal((await f.register(null)).status, 400)
  assert.equal((await f.register({ ...registration(), pushToken: 'x'.repeat(9000) })).status, 400)
  assert.equal((await f.register({ ...registration(), pushToken: 'x'.repeat(33000) })).status, 413)
  assert.equal((await f.event({ ...mail(), body: 'must never be accepted' })).status, 400)
  assert.equal((await f.register({ ...registration(), showPreview: 'false' })).status, 400)
  await f.query("UPDATE instance_binding SET status='DISABLED' WHERE platform_user_id=1")
  assert.equal((await f.register(registration())).status, 403)
  assert.deepEqual(f.calls, [])
})

test('workerd preview defaults on, sanitizes only sender/subject, and heartbeat opt-out affects already queued mail', async t => {
  const f = await fixture(t)
  const device = registration()
  assert.equal((await f.register(device)).status, 200)
  assert.deepEqual(await f.query('SELECT show_preview FROM push_device'), [{ show_preview: 1 }])
  const event = mail('201', { sender: '<b>Alice</b>\n\u202e', subject: '😀'.repeat(170) })
  assert.equal((await f.event(event)).status, 200)
  assert.equal((await f.event({ ...event, sender: 'replacement', subject: 'must not overwrite' })).status, 200)
  assert.deepEqual(await f.query('SELECT sender,subject FROM push_event'), [{ sender: 'Alice', subject: '😀'.repeat(160) }])
  await f.drain()
  assert.equal(f.calls[0].payload.notification.title, 'Alice')
  assert.equal(f.calls[0].payload.notification.body, '😀'.repeat(160))
  await f.event(mail('202', { sender: 'private sender', subject: 'private subject' }))
  assert.equal((await f.register({ ...device, showPreview: false })).status, 200)
  await f.drain()
  assert.equal(f.calls[1].payload.notification.title, '云笺集')
  assert.equal(f.calls[1].payload.notification.body, '您有一封新邮件，请打开应用查看')
  assert.equal(JSON.stringify(f.calls[1]).includes('private subject'), false)
})

test('workerd scrubs expired previews after 24h but retains event identity for seven-day deduplication', async t => {
  const f = await fixture(t)
  await f.register(registration())
  const event = mail('301', { sender: 'private sender', subject: 'private subject' })
  await f.event(event)
  await f.query('UPDATE push_event SET expires_at=1')
  await f.drain()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(await f.query('SELECT event_id,sender,subject FROM push_event'),
    [{ event_id: 'mail:301', sender: '', subject: '' }])
  await f.event(event)
  assert.deepEqual(await f.query('SELECT sender,subject FROM push_event'), [{ sender: '', subject: '' }])
  assert.deepEqual(await f.query('SELECT status FROM push_delivery'), [{ status: 'CANCELLED' }])
  await f.query('UPDATE push_event SET created_at=?', Date.now() - 8 * 86400000)
  await f.drain()
  assert.deepEqual(await f.query('SELECT event_id FROM push_event'), [])
})

test('workerd D1 durable event is idempotent and PS256 V3 sends only generic private-safe notification', async t => {
  const f = await fixture(t)
  const device = registration()
  assert.equal((await f.register(device)).status, 200)
  const event = mail('9007199254740993') // preserve decimal IDs beyond JS safe integer
  assert.equal((await f.event(event)).status, 200)
  assert.equal((await f.event(event)).status, 200)
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_delivery'), [{ n: 1 }])
  await f.drain()
  await f.drain()
  assert.equal(f.calls.length, 1)
  const sent = f.calls[0]
  assert.equal(sent.payload.notification.category, 'MAIL')
  assert.equal(sent.payload.notification.profileId, device.appProfileId)
  assert.equal(sent.payload.notification.title, '云笺集')
  assert.equal(sent.payload.notification.body, '您有一封新邮件，请打开应用查看')
  assert.deepEqual(sent.payload.notification.clickAction.data, { pushKind: 'new_mail', pushInstanceId: 'riordon-cloud-mail',
    pushOpenMode: 'detail',
    pushOwnerEmail: 'owner@push.test', pushAccountId: '57', pushEmailId: '9007199254740993', pushProfileId: device.appProfileId })
  assert.deepEqual(await f.query('SELECT status,attempts FROM push_delivery'), [{ status: 'SENT', attempts: 1 }])
})

test('workerd registration ownership, stable heartbeat revocation and stale logout are isolated', async t => {
  const f = await fixture(t)
  const first = registration()
  const old = (await (await f.register(first)).json()).data
  const heartbeat = (await (await f.register(first)).json()).data
  assert.equal(old.unregisterToken, heartbeat.unregisterToken)
  assert.equal((await f.call('/v1/push/devices', { ...registration(), pushToken: first.pushToken }, session(2))).status, 409)
  assert.equal((await f.call('/v1/push/devices', { ...registration(), deviceId: first.deviceId }, session(2))).status, 409)
  const newer = { ...first, appProfileId: randomUUID() }
  assert.equal((await f.register(newer)).status, 200)
  await f.call('/v1/push/devices/unregister', { deviceId: first.deviceId, appProfileId: first.appProfileId })
  await f.call('/v1/push/devices/revoke', old, '') // extra fields rejected; exact narrow shape below
  assert.equal((await f.call('/v1/push/devices/revoke', { deviceId: old.deviceId, appProfileId: old.appProfileId,
    unregisterToken: old.unregisterToken }, '')).status, 200)
  assert.deepEqual(await f.query("SELECT app_profile_id FROM push_device WHERE status='ACTIVE'"), [{ app_profile_id: newer.appProfileId }])
  assert.equal((await f.register(first)).status, 409)
  assert.equal((await f.event(mail())).status, 200)
  await f.drain()
  assert.equal(f.calls[0].payload.notification.profileId, newer.appProfileId)
})

test('workerd old heartbeat read before a new profile commit cannot revoke the new registration', async t => {
  const f = await fixture(t)
  const old = registration()
  assert.equal((await f.register(old)).status, 200)
  let announceRead
  const read = new Promise(resolve => { announceRead = resolve })
  let releaseRead
  const resume = new Promise(resolve => { releaseRead = resolve })
  f.pauseProfileRead(async observed => {
    assert.equal(observed.observedStatus, 'ACTIVE')
    announceRead()
    await resume
  })
  const pending = f.call('/v1/push/devices', old, session(), { 'X-Test-Pause-Profile-Read': '1' })
  await read
  const newer = { ...old, appProfileId: randomUUID() }
  try {
    assert.equal((await f.register(newer)).status, 200)
    assert.equal((await f.event(mail())).status, 200)
  } finally { releaseRead() }
  assert.equal((await pending).status, 409)
  assert.deepEqual(await f.query("SELECT app_profile_id FROM push_device WHERE status='ACTIVE'"),
    [{ app_profile_id: newer.appProfileId }])
  assert.deepEqual(await f.query('SELECT app_profile_id,status FROM push_delivery'),
    [{ app_profile_id: newer.appProfileId, status: 'PENDING' }])
  await f.drain()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].payload.notification.profileId, newer.appProfileId)
})

test('workerd scoped public revoke works after JWT expiry and scrubs the token', async t => {
  const f = await fixture(t)
  const device = registration()
  const saved = (await (await f.register(device)).json()).data
  await f.event(mail())
  assert.equal((await f.call('/v1/push/devices/revoke', { deviceId: device.deviceId, appProfileId: device.appProfileId,
    unregisterToken: randomUUID() }, '')).status, 200)
  assert.equal((await f.query('SELECT status FROM push_device'))[0].status, 'ACTIVE')
  assert.equal((await f.call('/v1/push/devices/revoke', { deviceId: device.deviceId, appProfileId: device.appProfileId,
    unregisterToken: saved.unregisterToken }, '')).status, 200)
  await f.drain()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(await f.query('SELECT status,push_token FROM push_device'), [{ status: 'REVOKED', push_token: '' }])
})

test('workerd events never attach to a later login, delayed source retry, or re-registered profile', async t => {
  const f = await fixture(t)
  const before = mail()
  await f.event(before)
  const device = registration()
  await f.register(device)
  await f.event(before)
  await f.event(mail('102', { receivedAt: Date.now() - 10000 }))
  await f.event(mail('103', { receivedAt: Date.now() - 2 * 86400000 }))
  await f.drain()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(await f.query('SELECT COUNT(*) n FROM push_delivery'), [{ n: 0 }])
})

for (const mutation of ["UPDATE platform_user SET status='DISABLED' WHERE platform_user_id=1",
  "UPDATE instance_binding SET local_user_key='999' WHERE platform_user_id=1",
  "DELETE FROM instance_binding WHERE platform_user_id=1",
  "UPDATE mail_instance SET status='DISABLED' WHERE instance_id='riordon-cloud-mail'"]) {
  test('workerd queued push rechecks identity and atomically revokes: ' + mutation.split(' WHERE')[0], async t => {
    const f = await fixture(t)
    await f.register(registration())
    await f.event(mail())
    await f.query(mutation)
    await f.drain()
    assert.deepEqual(f.calls, [])
    assert.equal((await f.query('SELECT status FROM push_delivery'))[0].status, 'CANCELLED')
  })
}

test('workerd retry, concurrent leases and stable notify IDs recover without duplicate parallel sends', async t => {
  let fail = true
  const f = await fixture(t, () => fail ? { status: 503, body: { code: '81000001' } } : { code: '80000000' })
  await f.register(registration())
  await f.event(mail())
  await Promise.all([f.drain(), f.drain()])
  assert.equal(f.calls.length, 1)
  assert.equal((await f.query('SELECT status FROM push_delivery'))[0].status, 'PENDING')
  fail = false
  await f.query("UPDATE push_delivery SET status='LEASED',lease_until=0")
  await f.drain()
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[0].payload.notification.notifyId, f.calls[1].payload.notification.notifyId)
  assert.equal(f.calls[0].payload.notification.appMessageId, f.calls[1].payload.notification.appMessageId)
  assert.equal((await f.query('SELECT status FROM push_delivery'))[0].status, 'SENT')
})

test('workerd recognizes invalid token but never invalidates tokens for missing Huawei entitlement', async t => {
  let reason = 'noRight'
  const f = await fixture(t, () => ({ code: '80300007', msg: JSON.stringify({ illegalTokens: { [reason]: ['synthetic'] } }) }))
  const device = registration()
  await f.register(device)
  await f.event(mail())
  await f.drain()
  assert.equal((await f.query('SELECT status FROM push_device'))[0].status, 'ACTIVE')
  reason = 'tokenFormatError'
  await f.event(mail('102'))
  await f.drain()
  assert.deepEqual(await f.query('SELECT status,push_token FROM push_device'), [{ status: 'INVALID', push_token: '' }])
})

test('workerd token rotation cancels old queued token snapshot; expiry stops abandoned devices', async t => {
  const f = await fixture(t)
  const device = registration()
  await f.register(device)
  await f.event(mail())
  await f.register({ ...device, pushToken: 'synthetic-rotated-token' })
  await f.drain()
  assert.deepEqual(f.calls, [])
  await f.event(mail('102'))
  await f.query('UPDATE push_device SET expires_at=1')
  await f.drain()
  assert.deepEqual(f.calls, [])
  assert.equal((await f.query('SELECT status FROM push_device'))[0].status, 'EXPIRED')
})

test('workerd D1 quotas bound authenticated registration, event intake and public scoped revocation', async t => {
  const f = await fixture(t)
  const device = registration()
  const saved = (await (await f.register(device)).json()).data
  await f.query("UPDATE push_rate_limit SET hits=30 WHERE rate_key='register:1'")
  assert.equal((await f.register(device)).status, 429)
  await f.query("UPDATE push_rate_limit SET window_start=window_start-1 WHERE rate_key='register:1'")
  assert.equal((await f.register(device)).status, 200)
  await f.event(mail())
  await f.query("UPDATE push_rate_limit SET hits=300 WHERE rate_key='events:anchor'")
  assert.equal((await f.event(mail('102'))).status, 429)
  const revoke = { deviceId: device.deviceId, appProfileId: device.appProfileId, unregisterToken: saved.unregisterToken }
  await f.call('/v1/push/devices/revoke', { ...revoke, unregisterToken: randomUUID() }, '')
  await f.query("UPDATE push_rate_limit SET hits=30 WHERE substr(rate_key,1,7)='revoke:'")
  assert.equal((await f.call('/v1/push/devices/revoke', revoke, '')).status, 429)
  assert.equal((await f.query('SELECT status FROM push_device'))[0].status, 'ACTIVE')
})

// Isolate trusted enqueue from polling transport using real migration tables.
// Only the fixture can seed a source; production external registration requires
// explicit consent and verifies the mailbox token with the registered service.
async function seedExternalSource(f) {
  const instanceId = 'external-test-instance'
  const device = registration()
  const now = Date.now()
  await f.query("INSERT INTO mail_instance(instance_id,display_name,api_base_url,origin_host,created_by) VALUES(?,'External','https://external.push.test/api','external.push.test',1)", instanceId)
  await f.query("INSERT INTO instance_binding(platform_user_id,instance_id,local_user_key,local_email) VALUES(1,?,'17','external@push.test')", instanceId)
  const binding = (await f.query('SELECT binding_id FROM instance_binding WHERE instance_id=?', instanceId))[0].binding_id
  await f.query(`INSERT INTO push_device(app_profile_id,device_id,platform_user_id,binding_id,local_user_key,local_email,
    push_token,token_hash,revoke_hash,status,created_at,updated_at,expires_at)
    VALUES(?,?,1,?,'17','external@push.test',?,?,?,'ACTIVE',?,?,?)`,
    device.appProfileId, device.deviceId, binding, device.pushToken, randomUUID(), legacyRevokeHash(device), now - 1000, now, now + 86400000)
  const guard = { appProfileId: device.appProfileId, sourceVersion: randomUUID(), leaseId: randomUUID() }
  await f.query(`INSERT INTO push_poll_source(app_profile_id,binding_id,instance_id,platform_user_id,device_id,
    local_user_key,local_email,base_url,encrypted_token,token_hash,source_version,cursor_email_id,status,
    expires_at,next_poll_at,lease_id,lease_until,created_at,updated_at)
    VALUES(?,?,?,1,?,'17','external@push.test','https://external.push.test/api','synthetic-cipher','synthetic-hash',?,'0','ACTIVE',?,?,?,?,?,?)`,
    device.appProfileId, binding, instanceId, device.deviceId, guard.sourceVersion,
    now + 86400000, now + 60000, guard.leaseId, now + 60000, now, now)
  return { instanceId, device, guard }
}

test('workerd trusted external events are namespaced, source-guarded, instance-scoped and inbox-only', async t => {
  const f = await fixture(t)
  const anchor = registration()
  await f.register(anchor)
  const external = await seedExternalSource(f)
  const event = mail('401', { accountId: '0', sender: 'External sender', subject: 'External subject' })
  assert.equal((await f.event(event)).status, 400)
  assert.equal((await f.event({ ...mail(), instanceId: external.instanceId })).status, 400)
  assert.equal((await f.enqueue(event, external.instanceId)).status, 403)
  assert.equal((await f.enqueue(event, external.instanceId, { ...external.guard, sourceVersion: 'stale' })).status, 200)
  assert.deepEqual(await f.query('SELECT event_id FROM push_event'), [])
  assert.equal((await f.enqueue(event, external.instanceId, external.guard)).status, 200)
  assert.equal((await f.event(mail('401'))).status, 200)
  await f.drain()
  assert.equal(f.calls.length, 2)
  const notice = f.calls.find(call => call.payload.notification.profileId === external.device.appProfileId).payload.notification
  assert.equal(notice.title, 'External sender')
  assert.equal(notice.body, 'External subject')
  assert.equal(notice.clickAction.data.pushInstanceId, external.instanceId)
  assert.equal(notice.clickAction.data.pushAccountId, '0')
  assert.equal(notice.clickAction.data.pushOpenMode, 'inbox')
  assert.deepEqual((await f.query('SELECT event_id FROM push_event ORDER BY event_id')).map(row => row.event_id),
    ['instance:external-test-instance:mail:401', 'mail:401'])
})

test('workerd external source revocation cancels queued notifications; instance disable does not revoke other instances', async t => {
  const f = await fixture(t)
  const anchor = registration()
  await f.register(anchor)
  const external = await seedExternalSource(f)
  await f.enqueue(mail('501', { accountId: '0' }), external.instanceId, external.guard)
  await f.query("UPDATE push_poll_source SET status='AUTH_REQUIRED',encrypted_token='' WHERE app_profile_id=?", external.device.appProfileId)
  await f.drain()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(await f.query('SELECT status FROM push_delivery'), [{ status: 'CANCELLED' }])
  await f.query("UPDATE mail_instance SET status='DISABLED' WHERE instance_id='riordon-cloud-mail'")
  assert.deepEqual(await f.query('SELECT status FROM push_device WHERE app_profile_id=?', external.device.appProfileId), [{ status: 'ACTIVE' }])
  assert.deepEqual(await f.query('SELECT status FROM push_device WHERE app_profile_id=?', anchor.appProfileId), [{ status: 'REVOKED' }])
  await f.query("UPDATE mail_instance SET status='DISABLED' WHERE instance_id=?", external.instanceId)
  assert.deepEqual(await f.query('SELECT status FROM push_device WHERE app_profile_id=?', external.device.appProfileId), [{ status: 'REVOKED' }])
  assert.deepEqual(await f.query('SELECT app_profile_id FROM push_poll_source'), [])
})

for (const external of [false, true]) {
  test('workerd stale ' + (external ? 'poll source' : 'anchor') + ' heartbeat cannot undo confirmed preview opt-out', async t => {
    const f = await fixture(t)
    const scope = external ? await seedExternalSource(f) : { device: registration() }
    const device = { ...scope.device, showPreview: true, ...(external ? {
      instanceId: scope.instanceId, cloudPollConsent: true, mailboxToken: 'synthetic-poll-session'
    } : {}) }
    assert.equal((await f.register(device)).status, 200)
    // Force both concurrent calls to calculate the same next revision. This
    // models a same-millisecond heartbeat without mutating the runtime clock.
    const revision = Date.now() + 1000000
    await f.query('UPDATE push_device SET updated_at=? WHERE app_profile_id=?', revision, device.appProfileId)
    let announceRead, releaseRead
    const read = new Promise(resolve => { announceRead = resolve })
    const resume = new Promise(resolve => { releaseRead = resolve })
    f.pauseProfileRead(async () => { announceRead(); await resume })
    const pauseHeader = external ? 'X-Test-Pause-Poll-Read' : 'X-Test-Pause-Profile-Read'
    const pending = f.call('/v1/push/devices', device, session(), { [pauseHeader]: '1' })
    await read
    let confirmed
    try {
      assert.equal((await f.register({ ...device, showPreview: false })).status, 200)
      confirmed = await f.query('SELECT show_preview,updated_at,token_hash FROM push_device WHERE app_profile_id=?', device.appProfileId)
    } finally { releaseRead() }
    assert.equal((await pending).status, 409)
    assert.deepEqual(await f.query('SELECT show_preview,updated_at,token_hash FROM push_device WHERE app_profile_id=?', device.appProfileId), confirmed)
    assert.equal(confirmed[0].show_preview, 0)
    assert.equal(confirmed[0].updated_at, revision + 1)
  })
}

test('workerd stale heartbeat cannot revert a token rotation or cancel delivery to the new token', async t => {
  const f = await fixture(t)
  const device = registration()
  await f.register(device)
  let announceRead, releaseRead
  const read = new Promise(resolve => { announceRead = resolve })
  const resume = new Promise(resolve => { releaseRead = resolve })
  f.pauseProfileRead(async () => { announceRead(); await resume })
  const pending = f.call('/v1/push/devices', device, session(), { 'X-Test-Pause-Profile-Read': '1' })
  await read
  const newToken = 'synthetic-rotated-' + randomUUID()
  try {
    assert.equal((await f.register({ ...device, pushToken: newToken, showPreview: false })).status, 200)
    await f.event(mail('601', { sender: 'Sensitive sender', subject: 'Sensitive subject' }))
  } finally { releaseRead() }
  assert.equal((await pending).status, 409)
  assert.deepEqual(await f.query('SELECT status FROM push_delivery'), [{ status: 'PENDING' }])
  await f.drain()
  assert.deepEqual(f.calls[0].target.token, [newToken])
  assert.equal(f.calls[0].payload.notification.body, '您有一封新邮件，请打开应用查看')
})

test('workerd source CAS loss cannot commit any device preview or token changes', async t => {
  const f = await fixture(t)
  const scope = await seedExternalSource(f)
  const device = { ...scope.device, instanceId: scope.instanceId, cloudPollConsent: true,
    mailboxToken: 'synthetic-poll-session', showPreview: false }
  await f.register(device)
  const before = await f.query('SELECT show_preview,updated_at,token_hash FROM push_device')
  let announceRead, releaseRead
  const read = new Promise(resolve => { announceRead = resolve })
  const resume = new Promise(resolve => { releaseRead = resolve })
  f.pauseProfileRead(async () => { announceRead(); await resume })
  const pending = f.call('/v1/push/devices', { ...device, showPreview: true }, session(), { 'X-Test-Pause-Poll-Read': '1' })
  await read
  try { await f.query('UPDATE push_poll_source SET source_version=?', randomUUID()) }
  finally { releaseRead() }
  assert.equal((await pending).status, 409)
  assert.deepEqual(await f.query('SELECT show_preview,updated_at,token_hash FROM push_device'), before)
})
