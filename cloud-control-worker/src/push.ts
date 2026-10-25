import { base64url, boundedJson, DAY_MS, DEVICE_TTL_MS, equalSecret, hash, opaqueId,
  onlyKeys, parseMailEvent, previewText, PushError, PUSH_ANCHOR_ID, type MailPushEvent } from './push-common.ts'
import { createHuaweiAuthorization, sendHuaweiPush, type PushTarget } from './huawei-push.ts'
import { preparePollRegistration, type PollSecrets } from './push-poll.ts'

export interface PushSecrets extends PollSecrets {
  PUSH_EVENT_SECRET?: string
  HUAWEI_PUSH_SERVICE_ACCOUNT?: string
}
export type PushEnv = PushSecrets & { DB: D1Database; PLATFORM_JWT_SECRET: string }
interface DeviceRow {
  app_profile_id: string; device_id: string; platform_user_id: number; binding_id: number
  token_hash: string; revoke_hash: string; status: string; expires_at: number; updated_at: number
}
interface Binding { binding_id: number; local_user_key: string; local_email: string; api_base_url: string }

async function limitRequests(env: PushEnv, key: string, maximum: number): Promise<void> {
  const now = Date.now()
  const window = Math.floor(now / 60000)
  const row = await env.DB.prepare(`INSERT INTO push_rate_limit(rate_key,window_start,hits,expires_at)
    VALUES(?,?,1,?) ON CONFLICT(rate_key) DO UPDATE SET
      hits=CASE WHEN push_rate_limit.window_start=excluded.window_start THEN push_rate_limit.hits+1 ELSE 1 END,
      window_start=excluded.window_start,expires_at=excluded.expires_at
    WHERE push_rate_limit.window_start<>excluded.window_start OR push_rate_limit.hits<? RETURNING hits`)
    .bind(key, window, now + 120000, maximum).first<{ hits: number }>()
  if (!row) throw new PushError(429, '推送请求过于频繁，请稍后重试')
}

async function revocationToken(env: PushEnv, deviceId: string, profile: string): Promise<string> {
  // Stable on heartbeats, different for every login generation. A lost heartbeat
  // response must not invalidate the client's already saved revoke credential.
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.PLATFORM_JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key,
    new TextEncoder().encode('push-revoke-v1\n' + deviceId + '\n' + profile))))
}

export async function registerPushDevice(request: Request, env: PushEnv, userId: number) {
  await limitRequests(env, 'register:' + userId, 30)
  const body = await boundedJson(request, 32768)
  onlyKeys(body, ['deviceId', 'pushToken', 'appProfileId', 'enabled', 'showPreview', 'instanceId', 'cloudPollConsent', 'mailboxToken', 'multiMailbox', 'unregisterToken'])
  const deviceId = opaqueId(body.deviceId)
  const profile = opaqueId(body.appProfileId)
  const instanceId = body.instanceId === undefined ? PUSH_ANCHOR_ID : body.instanceId
  const showPreview = body.showPreview === undefined ? true : body.showPreview
  const multiMailbox = body.multiMailbox === undefined ? false : body.multiMailbox
  if (typeof instanceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(instanceId) ||
    typeof showPreview !== 'boolean' || typeof multiMailbox !== 'boolean') throw new PushError(400, '推送注册参数无效')
  // Token format/length can evolve; this is a resource ceiling, not a fixed
  // Huawei token length. Never include it in an error, audit or log.
  if (body.enabled !== true || typeof body.pushToken !== 'string' || body.pushToken.length < 1 ||
    body.pushToken.length > 4096 || /[\s\u0000-\u001f]/.test(body.pushToken)) {
    throw new PushError(400, '推送注册参数无效')
  }
  const now = Date.now()
  const binding = await env.DB.prepare(
    `SELECT b.binding_id, b.local_user_key, lower(b.local_email) AS local_email,i.api_base_url FROM instance_binding b
     JOIN platform_user p ON p.platform_user_id=b.platform_user_id
     JOIN mail_instance i ON i.instance_id=b.instance_id
     WHERE b.platform_user_id=? AND b.instance_id=? AND b.status='ACTIVE'
       AND p.status='ACTIVE' AND i.status='ACTIVE' LIMIT 1`
  ).bind(userId, instanceId).first<Binding>()
  if (!binding || !/^[1-9][0-9]{0,19}$/.test(binding.local_user_key)) {
    throw new PushError(403, '请先登录并验证当前邮箱服务')
  }
  const previous = await env.DB.prepare('SELECT * FROM push_device WHERE app_profile_id=?')
    .bind(profile).first<DeviceRow>()
  const deviceRevision = await env.DB.prepare(`SELECT MAX(updated_at) AS revision FROM push_device
    WHERE device_id=? AND platform_user_id=? AND status='ACTIVE'`)
    .bind(deviceId, userId).first<{ revision: number | null }>()
  if (previous && (previous.device_id !== deviceId || previous.platform_user_id !== userId ||
    previous.binding_id !== binding.binding_id || previous.status !== 'ACTIVE' || previous.expires_at <= now)) {
    throw new PushError(409, '请刷新推送登录标识后重试')
  }
  // A client may persist this proof before its first upload. It can then revoke
  // a committed registration even if the response (and platform login) is lost.
  // Legacy callers derive the same HMAC as before; neither path may replace an
  // existing profile's proof, including by omitting a previously supplied one.
  const unregisterToken = body.unregisterToken === undefined ? await revocationToken(env, deviceId, profile)
    : opaqueId(body.unregisterToken)
  const revokeHash = await hash(unregisterToken)
  if (previous && !await equalSecret(revokeHash, previous.revoke_hash)) {
    throw new PushError(409, '推送撤销凭据已变化，请刷新推送登录标识')
  }
  // A timestamp is also the compare-and-swap revision. Increment even inside
  // the same millisecond so an older heartbeat cannot undo a confirmed privacy
  // change, rotate the token backwards, or extend a superseded registration.
  const observedDeviceRevision = deviceRevision?.revision ?? -1
  const deviceUpdatedAt = Math.max(now, (previous?.updated_at ?? -1) + 1, observedDeviceRevision + 1)
  const poll = instanceId !== PUSH_ANCHOR_ID ? await preparePollRegistration(env, {
    bindingId: binding.binding_id, instanceId, localUserKey: binding.local_user_key, localEmail: binding.local_email,
    baseUrl: binding.api_base_url, platformUserId: userId, deviceId, appProfileId: profile, deviceUpdatedAt
  }, body) : null
  const deviceGuard = previous ? `EXISTS (SELECT 1 FROM push_device WHERE app_profile_id=?
    AND updated_at=? AND status='ACTIVE' AND expires_at>?)` :
    `NOT EXISTS (SELECT 1 FROM push_device WHERE app_profile_id=?)`
  const deviceGuardArgs = previous ? [profile, previous.updated_at, now] : [profile]
  // Check the source generation BEFORE changing the device as well as inside
  // the source upsert. Otherwise a stale source CAS could leave a new device
  // preview/token setting committed despite the failed cloud-poll update.
  const sourceGuard = poll ? (poll.previousSourceVersion === null ?
    `NOT EXISTS (SELECT 1 FROM push_poll_source WHERE app_profile_id=?)` :
    `EXISTS (SELECT 1 FROM push_poll_source WHERE app_profile_id=? AND source_version=?)`) : '1=1'
  const sourceGuardArgs = poll ? (poll.previousSourceVersion === null ? [profile] : [profile, poll.previousSourceVersion]) : []
  const tokenHash = await hash(body.pushToken)
  const expiresAt = now + DEVICE_TTL_MS
  // All guards repeat within the atomic write: preflight reads cannot grant
  // authority across a concurrent unbind, token claim or account switch.
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO push_device
        (app_profile_id,device_id,platform_user_id,binding_id,local_user_key,local_email,push_token,
         token_hash,revoke_hash,status,created_at,updated_at,expires_at,show_preview,multi_mailbox)
        SELECT ?,?,?,?,?,?,?,?,?,'ACTIVE',?,?,?,?,? WHERE EXISTS
          (SELECT 1 FROM instance_binding b JOIN platform_user p ON p.platform_user_id=b.platform_user_id
           JOIN mail_instance i ON i.instance_id=b.instance_id
           WHERE b.binding_id=? AND b.platform_user_id=? AND b.instance_id=? AND b.local_user_key=?
             AND lower(b.local_email)=? AND b.status='ACTIVE' AND p.status='ACTIVE' AND i.status='ACTIVE')
        AND ${deviceGuard} AND ${sourceGuard}
        AND NOT EXISTS(SELECT 1 FROM push_device WHERE device_id=? AND platform_user_id=? AND status='ACTIVE'
          AND token_hash<>? AND updated_at>?)
        ON CONFLICT(app_profile_id) DO UPDATE SET push_token=excluded.push_token,
          token_hash=excluded.token_hash, revoke_hash=excluded.revoke_hash, updated_at=excluded.updated_at,
          expires_at=excluded.expires_at, show_preview=excluded.show_preview,multi_mailbox=excluded.multi_mailbox
        WHERE push_device.status='ACTIVE' AND push_device.device_id=excluded.device_id
          AND push_device.platform_user_id=excluded.platform_user_id AND push_device.binding_id=excluded.binding_id
          AND push_device.updated_at=?`)
        .bind(profile, deviceId, userId, binding.binding_id, binding.local_user_key, binding.local_email,
          body.pushToken, tokenHash, revokeHash, now, deviceUpdatedAt, expiresAt, showPreview ? 1 : 0, multiMailbox ? 1 : 0,
          binding.binding_id, userId, instanceId, binding.local_user_key, binding.local_email,
          ...deviceGuardArgs, ...sourceGuardArgs, deviceId, userId, tokenHash, observedDeviceRevision,
          previous?.updated_at ?? -1),
      ...(poll?.persistStatements || []),
      env.DB.prepare(`UPDATE push_delivery SET status='CANCELLED', lease_id=NULL, lease_until=0
        WHERE app_profile_id=? AND token_hash<>? AND status IN ('PENDING','LEASED')
          AND EXISTS (SELECT 1 FROM push_device WHERE app_profile_id=? AND token_hash=?
            AND updated_at=? AND show_preview=? AND status='ACTIVE')`)
        .bind(profile, tokenHash, profile, tokenHash, deviceUpdatedAt, showPreview ? 1 : 0)
    ])
  } catch {
    throw new PushError(409, '设备推送已被绑定，请先完成原登录的注销')
  }
  const stored = await env.DB.prepare(`SELECT app_profile_id FROM push_device
    WHERE app_profile_id=? AND device_id=? AND platform_user_id=? AND token_hash=? AND status='ACTIVE'
      AND updated_at=? AND show_preview=?`)
    .bind(profile, deviceId, userId, tokenHash, deviceUpdatedAt, showPreview ? 1 : 0).first()
  if (!stored) throw new PushError(409, '推送注册未完成，请检查绑定或设备数量')
  if (poll) {
    const source = await env.DB.prepare(`SELECT 1 FROM push_poll_source WHERE app_profile_id=? AND binding_id=?
      AND platform_user_id=? AND instance_id=? AND status='ACTIVE' AND expires_at>? AND token_hash=? AND source_version=?`)
      .bind(profile, binding.binding_id, userId, instanceId, now, await hash(body.mailboxToken as string), poll.sourceVersion).first()
    if (!source) throw new PushError(409, '云端代查授权未完成，请重试')
  }
  return { deviceId, appProfileId: profile, expiresAt, unregisterToken }
}

export async function unregisterPushDevice(request: Request, env: PushEnv, userId?: number) {
  await limitRequests(env, userId === undefined ?
    'revoke:' + await hash(request.headers.get('CF-Connecting-IP') || 'no-ip') : 'unregister:' + userId, 30)
  const body = await boundedJson(request)
  onlyKeys(body, userId === undefined ? ['deviceId', 'appProfileId', 'unregisterToken'] : ['deviceId', 'appProfileId'])
  const deviceId = opaqueId(body.deviceId)
  const profile = opaqueId(body.appProfileId)
  if (userId === undefined) {
    const token = opaqueId(body.unregisterToken)
    const provided = await hash(token)
    const now = Date.now()
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO push_registration_revocation(device_id,app_profile_id,revoke_hash,expires_at)
        VALUES(?,?,?,?) ON CONFLICT(device_id,app_profile_id,revoke_hash)
        DO UPDATE SET expires_at=MAX(expires_at,excluded.expires_at)`)
        .bind(deviceId, profile, provided, now + DAY_MS),
      env.DB.prepare(`UPDATE push_device SET status='REVOKED',push_token='',updated_at=?
        WHERE device_id=? AND app_profile_id=? AND revoke_hash=?`)
        .bind(now, deviceId, profile, provided)
    ])
  } else {
    await env.DB.prepare(`UPDATE push_device SET status='REVOKED',push_token='',updated_at=?
      WHERE device_id=? AND app_profile_id=? AND platform_user_id=?`)
      .bind(Date.now(), deviceId, profile, userId).run()
  }
  // Uniform response avoids a public profile-existence oracle.
  return { revoked: true }
}

interface PushStatusRow {
  status: string; expires_at: number; instance_id: string | null; valid_binding: number
  source_status: string | null; source_expiry: number | null; next_poll_at: number | null
  failures: number | null; last_success_at: number; poll_success_at: number | null
  webhook_enabled: number
}

export async function getPushStatus(request: Request, env: PushEnv, userId: number) {
  await limitRequests(env, 'status:' + userId, 120)
  const params = new URL(request.url).searchParams
  const deviceId = opaqueId(params.get('deviceId'))
  const profile = opaqueId(params.get('appProfileId'))
  const now = Date.now()
  // Return only health metadata for an exact owner/device/profile triple. A
  // guessed foreign profile is indistinguishable from a nonexistent profile.
  const row = await env.DB.prepare(`SELECT d.status,d.expires_at,d.last_success_at,b.instance_id,
    CASE WHEN b.status='ACTIVE' AND i.status='ACTIVE' AND p.status='ACTIVE'
      AND b.platform_user_id=d.platform_user_id AND b.local_user_key=d.local_user_key
      AND lower(b.local_email)=d.local_email THEN 1 ELSE 0 END AS valid_binding,
    s.status AS source_status,s.expires_at AS source_expiry,s.next_poll_at,s.failures,s.last_success_at AS poll_success_at,
    CASE WHEN c.status='ACTIVE' AND c.api_base_url=i.api_base_url THEN 1 ELSE 0 END AS webhook_enabled
    FROM push_device d LEFT JOIN instance_binding b ON b.binding_id=d.binding_id
    LEFT JOIN platform_user p ON p.platform_user_id=d.platform_user_id
    LEFT JOIN mail_instance i ON i.instance_id=b.instance_id
    LEFT JOIN push_poll_source s ON s.app_profile_id=d.app_profile_id AND s.device_id=d.device_id
      AND s.platform_user_id=d.platform_user_id AND s.binding_id=d.binding_id AND s.base_url=i.api_base_url
    LEFT JOIN push_webhook_config c ON c.instance_id=b.instance_id
    WHERE d.app_profile_id=? AND d.device_id=? AND d.platform_user_id=?`)
    .bind(profile, deviceId, userId).first<PushStatusRow>()
  if (!row) return { state: 'NOT_FOUND', mode: 'direct', lastSuccessAt: 0, nextRetryAt: 0,
    failures: 0, pendingDeliveries: 0, checkedAt: now }
  const external = row.instance_id !== PUSH_ANCHOR_ID
  const state = row.status === 'EXPIRED' || row.expires_at <= now ? 'EXPIRED' :
    row.status !== 'ACTIVE' || !row.valid_binding ? 'REVOKED' :
    external && (!row.source_status || row.source_status === 'AUTH_REQUIRED' || (row.source_expiry ?? 0) <= now)
      ? 'AUTH_REQUIRED' : 'ACTIVE'
  const deliveries = await env.DB.prepare(`SELECT COUNT(*) AS pending,
    MIN(CASE WHEN q.status='LEASED' THEN q.lease_until ELSE q.next_attempt_at END) AS retry_at
    FROM push_delivery q JOIN push_event e ON e.event_id=q.event_id
    WHERE q.app_profile_id=? AND q.status IN ('PENDING','LEASED') AND e.expires_at>?`)
    .bind(profile, now).first<{ pending: number; retry_at: number | null }>()
  const retryTimes = [external ? row.next_poll_at ?? 0 : 0, deliveries?.retry_at ?? 0].filter(value => value > 0)
  return { state, mode: external ? row.webhook_enabled ? 'webhook' : 'poll' : 'direct',
    lastSuccessAt: external ? row.poll_success_at ?? 0 : row.last_success_at,
    nextRetryAt: state === 'ACTIVE' && retryTimes.length ? Math.min(...retryTimes) : 0,
    failures: row.failures ?? 0, pendingDeliveries: state === 'ACTIVE' ? deliveries?.pending ?? 0 : 0, checkedAt: now }
}

export async function acceptPushEvent(request: Request, env: PushEnv) {
  const secret = env.PUSH_EVENT_SECRET || ''
  if (secret.length < 32) throw new PushError(503, '推送事件服务尚未配置')
  const authorization = request.headers.get('Authorization') || ''
  if (authorization.length > 512 || !await equalSecret(authorization, 'Bearer ' + secret)) {
    throw new PushError(401, '推送事件认证失败')
  }
  await limitRequests(env, 'events:anchor', 300)
  const now = Date.now()
  const event = parseMailEvent(await boundedJson(request), now)
  return enqueueMailPushEvent(env, event, PUSH_ANCHOR_ID, now)
}

// Trusted internal producers only. The public/service event endpoint is pinned
// to the anchor instance; other instances enter here after verified polling.
export interface PollSourceGuard { appProfileId: string; sourceVersion: string; leaseId: string }
export async function enqueueMailPushEvent(env: PushEnv, event: MailPushEvent,
  instanceId = PUSH_ANCHOR_ID, now = Date.now(), guard?: PollSourceGuard) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(instanceId)) throw new PushError(400, '推送实例标识无效')
  const external = instanceId !== PUSH_ANCHOR_ID
  if (external && !guard) throw new PushError(403, '推送代查来源无效')
  // Standard Cloud Mail 3.3 list metadata may omit per-mail mailbox IDs. Zero
  // is allowed only for verified internal polling and always opens the inbox.
  const inboxOnly = external && event.accountId === '0'
  event = { ...parseMailEvent({ ...event, accountId: inboxOnly ? '1' : event.accountId }, now),
    accountId: inboxOnly ? '0' : event.accountId }
  const eventId = instanceId === PUSH_ANCHOR_ID ? event.eventId : 'instance:' + instanceId + ':' + event.eventId
  // Old source-outbox retries are acknowledged and discarded, never replayed.
  if (event.receivedAt + DAY_MS <= now) return { accepted: true }
  const sourceGuard = guard ? `EXISTS (SELECT 1 FROM push_poll_source s
    JOIN push_device pd ON pd.app_profile_id=s.app_profile_id AND pd.binding_id=s.binding_id
      AND pd.platform_user_id=s.platform_user_id AND pd.device_id=s.device_id
      AND pd.local_user_key=s.local_user_key AND pd.local_email=s.local_email
    JOIN instance_binding pb ON pb.binding_id=s.binding_id AND pb.platform_user_id=s.platform_user_id
      AND pb.instance_id=s.instance_id AND pb.local_user_key=s.local_user_key AND lower(pb.local_email)=s.local_email
    JOIN platform_user pu ON pu.platform_user_id=s.platform_user_id
    JOIN mail_instance pi ON pi.instance_id=s.instance_id
    WHERE s.app_profile_id=? AND s.source_version=? AND s.lease_id=?
      AND s.instance_id=? AND s.local_user_key=? AND s.status='ACTIVE' AND s.lease_until>? AND s.expires_at>?
      AND pd.status='ACTIVE' AND pd.expires_at>? AND pb.status='ACTIVE' AND pu.status='ACTIVE' AND pi.status='ACTIVE'
      AND pi.api_base_url=s.base_url)` : '1=1'
  const guardArgs = guard ? [guard.appProfileId, guard.sourceVersion, guard.leaseId, instanceId, event.localUserId, now, now, now] : []
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO push_event
      (event_id,email_id,account_id,local_user_key,received_at,created_at,expires_at,instance_id,sender,subject)
      SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${sourceGuard} ON CONFLICT(event_id) DO NOTHING`)
      .bind(eventId, event.emailId, event.accountId, event.localUserId, event.receivedAt, now, event.receivedAt + DAY_MS,
        instanceId, previewText(event.sender, 80), previewText(event.subject, 160), ...guardArgs),
    env.DB.prepare(`INSERT INTO push_delivery(event_id,app_profile_id,token_hash,next_attempt_at)
      SELECT e.event_id,d.app_profile_id,d.token_hash,? FROM push_event e
      JOIN instance_binding b ON b.instance_id=e.instance_id AND b.local_user_key=e.local_user_key AND b.status='ACTIVE'
      JOIN platform_user p ON p.platform_user_id=b.platform_user_id AND p.status='ACTIVE'
      JOIN mail_instance i ON i.instance_id=b.instance_id AND i.status='ACTIVE'
      JOIN push_device d ON d.binding_id=b.binding_id AND d.platform_user_id=p.platform_user_id
        AND d.local_user_key=b.local_user_key AND d.local_email=lower(b.local_email)
      WHERE e.event_id=? AND e.instance_id=? AND e.email_id=? AND e.account_id=? AND e.local_user_key=? AND e.received_at=?
        AND e.enqueued=0 AND d.status='ACTIVE' AND d.expires_at>? AND d.created_at<=e.received_at
        AND (e.instance_id=? OR EXISTS (SELECT 1 FROM push_poll_source ps WHERE ps.app_profile_id=d.app_profile_id
          AND ps.binding_id=b.binding_id AND ps.instance_id=e.instance_id AND ps.status='ACTIVE' AND ps.expires_at>?
          AND ps.base_url=i.api_base_url AND ps.local_user_key=d.local_user_key AND ps.local_email=d.local_email))
        AND ${sourceGuard}
      ON CONFLICT(event_id,app_profile_id) DO NOTHING`)
      .bind(now, eventId, instanceId, event.emailId, event.accountId, event.localUserId, event.receivedAt, now,
        PUSH_ANCHOR_ID, now, ...guardArgs),
    env.DB.prepare(`UPDATE push_event SET enqueued=1 WHERE event_id=? AND ${sourceGuard}`).bind(eventId, ...guardArgs)
  ])
  const saved = await env.DB.prepare('SELECT account_id,local_user_key,received_at FROM push_event WHERE event_id=?')
    .bind(eventId).first<{ account_id: string; local_user_key: string; received_at: number }>()
  if (!saved && guard) return { accepted: true } // A revoked/replaced source has no authority to enqueue.
  if (!saved || saved.account_id !== event.accountId || saved.local_user_key !== event.localUserId ||
    saved.received_at !== event.receivedAt) throw new PushError(409, '推送事件标识冲突')
  return { accepted: true }
}

interface Delivery { delivery_id: number; attempts: number }
type DeliveryTarget = PushTarget & { token_hash: string }

async function finish(env: PushEnv, id: number, lease: string, status: string, code: string, next = 0) {
  await env.DB.prepare(`UPDATE push_delivery SET status=?,result_code=?,next_attempt_at=?,lease_id=NULL,lease_until=0
    WHERE delivery_id=? AND lease_id=? AND status='LEASED'`).bind(status, code, next, id, lease).run()
}

export async function drainPushOutbox(env: PushEnv, deadline = Date.now() + 20000, maximum = 20): Promise<void> {
  if (!env.HUAWEI_PUSH_SERVICE_ACCOUNT) return // Pending rows survive configuration outages.
  const started = Date.now()
  const due = await env.DB.prepare(`SELECT delivery_id,attempts FROM push_delivery
    WHERE (status='PENDING' AND next_attempt_at<=?) OR (status='LEASED' AND lease_until<=?)
    ORDER BY next_attempt_at,delivery_id LIMIT ?`).bind(started, started, maximum).all<Delivery>()
  if (due.results.length === 0) return
  let auth: { url: string; jwt: string }
  try { auth = await createHuaweiAuthorization(env.HUAWEI_PUSH_SERVICE_ACCOUNT) }
  catch { console.error('push_configuration_invalid'); return }
  for (const delivery of due.results) {
    if (Date.now() >= deadline) break
    const now = Date.now()
    const lease = crypto.randomUUID()
    const claimed = await env.DB.prepare(`UPDATE push_delivery SET status='LEASED',lease_id=?,lease_until=?,attempts=attempts+1
      WHERE delivery_id=? AND ((status='PENDING' AND next_attempt_at<=?) OR (status='LEASED' AND lease_until<=?))
      RETURNING attempts`).bind(lease, now + 60000, delivery.delivery_id, now, now).first<{ attempts: number }>()
    if (!claimed) continue
    const target = await env.DB.prepare(`SELECT d.app_profile_id,d.push_token,d.token_hash,d.local_email,d.show_preview,
      e.event_id,e.email_id,e.account_id,e.expires_at,e.instance_id,e.sender,e.subject FROM push_delivery q
      JOIN push_event e ON e.event_id=q.event_id
      JOIN push_device d ON d.app_profile_id=q.app_profile_id AND d.token_hash=q.token_hash
      JOIN instance_binding b ON b.binding_id=d.binding_id AND b.platform_user_id=d.platform_user_id
        AND b.local_user_key=d.local_user_key AND lower(b.local_email)=d.local_email
      JOIN platform_user p ON p.platform_user_id=d.platform_user_id
      JOIN mail_instance i ON i.instance_id=b.instance_id
      WHERE q.delivery_id=? AND q.lease_id=? AND q.status='LEASED' AND d.status='ACTIVE'
        AND b.status='ACTIVE' AND p.status='ACTIVE' AND i.status='ACTIVE' AND b.instance_id=e.instance_id
        AND b.local_user_key=e.local_user_key AND d.created_at<=e.received_at AND d.expires_at>? AND e.expires_at>?
        AND (e.instance_id=? OR EXISTS (SELECT 1 FROM push_poll_source ps WHERE ps.app_profile_id=d.app_profile_id
          AND ps.binding_id=b.binding_id AND ps.instance_id=e.instance_id AND ps.status='ACTIVE' AND ps.expires_at>?
          AND ps.base_url=i.api_base_url AND ps.local_user_key=d.local_user_key AND ps.local_email=d.local_email))`)
      .bind(delivery.delivery_id, lease, now, now, PUSH_ANCHOR_ID, now).first<DeliveryTarget>()
    if (!target) { await finish(env, delivery.delivery_id, lease, 'CANCELLED', 'inactive'); continue }
    if (claimed.attempts > 6) { await finish(env, delivery.delivery_id, lease, 'FAILED', 'retry_limit'); continue }
    const result = await sendHuaweiPush(auth, target)
    if (result.kind === 'sent') {
      await env.DB.prepare(`UPDATE push_device SET last_success_at=?
        WHERE app_profile_id=? AND token_hash=? AND status='ACTIVE'`)
        .bind(Date.now(), target.app_profile_id, target.token_hash).run()
    }
    if (result.kind === 'invalid') {
      await finish(env, delivery.delivery_id, lease, 'FAILED', result.code)
      // A delayed failure for an old token must never invalidate a rotated one.
      await env.DB.prepare(`UPDATE push_device SET status='INVALID',push_token='',updated_at=?
        WHERE app_profile_id=? AND token_hash=? AND status='ACTIVE'`)
        .bind(Date.now(), target.app_profile_id, target.token_hash).run()
      continue
    }
    const retry = result.kind === 'retry' && claimed.attempts < 6
    const next = Date.now() + Math.min(3600000, 60000 * 2 ** (claimed.attempts - 1))
    await finish(env, delivery.delivery_id, lease,
      result.kind === 'sent' ? 'SENT' : retry ? 'PENDING' : 'FAILED', result.code, retry ? next : 0)
  }
}

export async function maintainPushOutbox(env: PushEnv, deadline = Date.now() + 20000, maximum = 20): Promise<void> {
  const now = Date.now()
  // Bounded maintenance; no unbounded scans/writes or new billable queue service.
  await env.DB.batch([
    env.DB.prepare(`UPDATE push_event SET sender='',subject='' WHERE event_id IN
      (SELECT event_id FROM push_event WHERE expires_at<=? AND (sender<>'' OR subject<>'')
        ORDER BY expires_at LIMIT 1000)`).bind(now),
    env.DB.prepare(`UPDATE push_device SET status='EXPIRED',push_token='',updated_at=? WHERE app_profile_id IN
      (SELECT app_profile_id FROM push_device WHERE status='ACTIVE' AND expires_at<=? LIMIT 50)`).bind(now, now),
    env.DB.prepare(`DELETE FROM push_event WHERE event_id IN
      (SELECT event_id FROM push_event WHERE created_at<? ORDER BY created_at LIMIT 50)`).bind(now - 7 * DAY_MS),
    env.DB.prepare(`DELETE FROM push_device WHERE app_profile_id IN
      (SELECT app_profile_id FROM push_device WHERE status<>'ACTIVE' AND updated_at<? ORDER BY updated_at LIMIT 50)`)
      .bind(now - 90 * DAY_MS),
    env.DB.prepare(`DELETE FROM push_rate_limit WHERE rate_key IN
      (SELECT rate_key FROM push_rate_limit WHERE expires_at<? LIMIT 50)`).bind(now),
    env.DB.prepare(`DELETE FROM push_registration_revocation WHERE rowid IN
      (SELECT rowid FROM push_registration_revocation WHERE expires_at<=? ORDER BY expires_at LIMIT 100)`).bind(now)
  ])
  await drainPushOutbox(env, deadline, maximum)
}
