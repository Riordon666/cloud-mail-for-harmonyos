import { base64url, boundedJson, DAY_MS, decimalId, hash, objectValue, previewText,
  PushError, PUSH_ANCHOR_ID, type MailPushEvent } from './push-common.ts'

export interface PollSecrets { PUSH_POLL_KEY?: string }
export type PollEnv = PollSecrets & { DB: D1Database }
export interface PollRegistrationContext {
  bindingId: number; instanceId: string; localUserKey: string; localEmail: string
  baseUrl: string; platformUserId: number; deviceId: string; appProfileId: string
  deviceUpdatedAt?: number
}
export interface PollSourceGuard { appProfileId: string; sourceVersion: string; leaseId: string }
export type PollEnqueue = (event: MailPushEvent, instanceId: string,
  guard: PollSourceGuard) => Promise<{ accepted: boolean }>
export interface PollBudget { remainingSources: number; remainingMails: number; deadline: number }
// Two HTTPS calls per source. Leave room under the Free plan's external fetch
// ceiling for delivery, and bound the per-mail D1 work independently of time.
export function createPollBudget(deadline = Date.now() + 18000): PollBudget {
  return { remainingSources: 18, remainingMails: 40, deadline }
}
interface PollSource {
  app_profile_id: string; binding_id: number; instance_id: string; platform_user_id: number
  device_id: string; local_user_key: string; local_email: string; base_url: string
  encrypted_token: string; token_hash: string; source_version: string; cursor_email_id: string
  status: string; expires_at: number; lease_id: string; lease_until: number; failures: number
}
interface PollMail { emailId: string; pending: boolean; notify: boolean; receivedAt: number; sender: string; subject: string }
const encoder = new TextEncoder()

// The caller obtains baseUrl from the registered ACTIVE DB instance, never from
// request JSON. Reject local/IP destinations and redirects before sending auth.
export function safePollBaseUrl(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new PushError(422, '邮箱服务地址不支持云端代查') }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
    (url.port && url.port !== '443') || !host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') ||
    host.endsWith('.') || /(^|\.)(localhost|local|internal|lan|home)$/.test(host) ||
    !/^[a-z0-9.-]+$/.test(host)) throw new PushError(422, '邮箱服务地址不支持云端代查')
  return url.toString().replace(/\/$/, '')
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(normalized), character => character.charCodeAt(0))
}

async function encryptionKey(env: PollEnv): Promise<CryptoKey> {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    const secret = env.PUSH_POLL_KEY || ''
    if (!/^[A-Za-z0-9+/]{43}=$/.test(secret)) throw new Error('format')
    bytes = decodeBase64(secret)
    if (bytes.length !== 32) throw new Error('length')
  } catch { throw new PushError(503, '云端代查尚未配置') }
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

function aad(context: PollRegistrationContext): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify(['cloud-mail-poll-v1', context.appProfileId, context.bindingId,
    context.instanceId, context.platformUserId, context.deviceId, context.localUserKey,
    context.localEmail.toLowerCase(), context.baseUrl]))
}

function sourceContext(source: PollSource): PollRegistrationContext {
  return { appProfileId: source.app_profile_id, bindingId: source.binding_id, instanceId: source.instance_id,
    platformUserId: source.platform_user_id, deviceId: source.device_id, localUserKey: source.local_user_key,
    localEmail: source.local_email, baseUrl: source.base_url }
}

async function encryptToken(key: CryptoKey, context: PollRegistrationContext, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(context) }, key,
    encoder.encode(token))
  return base64url(iv) + '.' + base64url(new Uint8Array(encrypted))
}

async function decryptToken(key: CryptoKey, source: PollSource): Promise<string> {
  const parts = source.encrypted_token.split('.')
  if (parts.length !== 2) throw new PushError(401, '请重新授权云端代查')
  try {
    const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decodeBase64(parts[0]),
      additionalData: aad(sourceContext(source)) }, key, decodeBase64(parts[1]))
    return new TextDecoder('utf-8', { fatal: true }).decode(clear)
  } catch { throw new PushError(401, '请重新授权云端代查') }
}

async function remoteJson(baseUrl: string, path: string, token: string,
  deadline = Number.POSITIVE_INFINITY): Promise<Record<string, unknown>> {
  let response: Response
  try {
    const timeout = Math.min(5000, deadline - Date.now())
    if (timeout <= 0) throw new Error('poll_budget_exhausted')
    response = await fetch(safePollBaseUrl(baseUrl) + path, { headers: { Accept: 'application/json', Authorization: token },
      redirect: 'manual', signal: AbortSignal.timeout(timeout) })
  } catch { throw new PushError(502, '邮箱服务暂时无法代查') }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    throw new PushError(401, '邮箱授权已失效，请重新登录')
  }
  if (!response.ok || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel()
    throw new PushError(502, '邮箱服务暂时无法代查')
  }
  let envelope: Record<string, unknown>
  try { envelope = await boundedJson(response, 128 * 1024) }
  catch { throw new PushError(502, '邮箱服务代查响应无效') }
  if (envelope.code === 401 || envelope.code === 403) throw new PushError(401, '邮箱授权已失效，请重新登录')
  if (envelope.code !== 200) throw new PushError(502, '邮箱服务代查响应无效')
  try { return objectValue(envelope.data) }
  catch { throw new PushError(502, '邮箱服务代查响应无效') }
}

async function verifyOwner(context: PollRegistrationContext, token: string,
  deadline = Number.POSITIVE_INFINITY): Promise<void> {
  const user = await remoteJson(context.baseUrl, '/my/loginUserInfo', token, deadline)
  let id: string
  try { id = decimalId(user.userId) } catch { throw new PushError(401, '邮箱身份无法验证，请重新登录') }
  if (id !== context.localUserKey || typeof user.email !== 'string' ||
    user.email.trim().toLowerCase() !== context.localEmail.toLowerCase()) {
    throw new PushError(401, '邮箱身份已变化，请重新登录')
  }
}

function receiptTime(value: unknown, now: number): number {
  if (typeof value !== 'string' || value.length > 64) return now
  const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? value.replace(' ', 'T') + 'Z' : value
  if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(normalized)) return now
  const time = Date.parse(normalized)
  return Number.isSafeInteger(time) && time > 0 && time <= now + 300000 ? time : now
}

function smallInteger(value: unknown, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > maximum) {
    throw new PushError(422, '邮箱服务未返回有效邮件状态')
  }
  return value
}

function parseMail(value: unknown, context: PollRegistrationContext, now: number): PollMail {
  const row = objectValue(value)
  const emailId = decimalId(row.emailId)
  // Older Cloud Mail 3.3 brief responses omit these fields. The normal user API
  // is scoped to the separately verified session; supplied metadata must agree.
  if (row.userId !== undefined && decimalId(row.userId) !== context.localUserKey) {
    throw new PushError(401, '邮箱列表身份不匹配')
  }
  if (row.accountId !== undefined) decimalId(row.accountId)
  const type = smallInteger(row.type, 1)
  const status = smallInteger(row.status, 8)
  const unread = smallInteger(row.unread, 1)
  const deleted = smallInteger(row.isDel, 1)
  if (type !== 0) throw new PushError(422, '邮箱服务未返回收件列表')
  return { emailId, pending: status === 6 && deleted === 0, notify: status === 0 && unread === 0 && deleted === 0,
    receivedAt: receiptTime(row.createTime, now), sender: previewText(row.name || row.sendEmail || '', 80),
    subject: previewText(row.subject || '', 160) }
}

async function mailList(context: PollRegistrationContext, token: string, cursor?: string,
  deadline = Number.POSITIVE_INFINITY): Promise<PollMail[]> {
  const path = '/email/list?type=0&accountId=0&allReceive=1&full=0&size=' + (cursor === undefined ? '1' : '20') +
    '&timeSort=' + (cursor === undefined ? '0' : '1') + (cursor === undefined ? '' : '&emailId=' + cursor)
  const result = await remoteJson(context.baseUrl, path, token, deadline)
  if (!Array.isArray(result.list) || result.list.length > (cursor === undefined ? 1 : 20)) {
    throw new PushError(422, '邮箱服务未返回有效摘要列表')
  }
  const rows = result.list.map(row => parseMail(row, context, Date.now()))
  if (cursor !== undefined) {
    let previous = BigInt(cursor)
    for (const row of rows) {
      if (BigInt(row.emailId) <= previous) throw new PushError(422, '邮箱服务未按游标返回邮件')
      previous = BigInt(row.emailId)
    }
  }
  return rows
}

// Used inside the registration batch, after the push_device upsert. Every
// authority check is repeated here; preflight reads never authorize a write.
const REGISTRATION_GUARD = `EXISTS (SELECT 1 FROM push_device d
  JOIN instance_binding b ON b.binding_id=d.binding_id
  JOIN platform_user p ON p.platform_user_id=d.platform_user_id
  JOIN mail_instance i ON i.instance_id=b.instance_id
  WHERE d.app_profile_id=? AND d.device_id=? AND d.platform_user_id=? AND d.binding_id=?
    AND d.local_user_key=? AND d.local_email=? AND d.status='ACTIVE' AND d.expires_at>?
    AND b.platform_user_id=d.platform_user_id AND b.local_user_key=d.local_user_key
    AND lower(b.local_email)=d.local_email AND b.instance_id=? AND b.status='ACTIVE'
    AND p.status='ACTIVE' AND i.status='ACTIVE' AND i.api_base_url=?
    AND (? IS NULL OR d.updated_at=?))`

export async function preparePollRegistration(env: PollEnv, context: PollRegistrationContext,
  body: Record<string, unknown>): Promise<{ persistStatements: D1PreparedStatement[];
    sourceVersion: string; previousSourceVersion: string | null }> {
  if (context.instanceId === PUSH_ANCHOR_ID) throw new PushError(400, '主实例无需云端代查')
  if (body.cloudPollConsent !== true || typeof body.mailboxToken !== 'string' ||
    body.mailboxToken.length < 1 || body.mailboxToken.length > 8192 || /[\u0000-\u001f\u007f]/.test(body.mailboxToken)) {
    throw new PushError(403, '需要明确同意云端代查并提供当前邮箱授权')
  }
  safePollBaseUrl(context.baseUrl)
  const key = await encryptionKey(env)
  // Validate the DB context before sending credentials to the registered origin.
  const binding = await env.DB.prepare(`SELECT 1 FROM instance_binding b
    JOIN platform_user p ON p.platform_user_id=b.platform_user_id JOIN mail_instance i ON i.instance_id=b.instance_id
    WHERE b.binding_id=? AND b.platform_user_id=? AND b.instance_id=? AND b.local_user_key=?
      AND lower(b.local_email)=? AND b.status='ACTIVE' AND p.status='ACTIVE' AND i.status='ACTIVE' AND i.api_base_url=?`)
    .bind(context.bindingId, context.platformUserId, context.instanceId, context.localUserKey,
      context.localEmail.toLowerCase(), context.baseUrl).first()
  if (!binding) throw new PushError(403, '当前邮箱绑定已失效')
  const previous = await env.DB.prepare('SELECT * FROM push_poll_source WHERE app_profile_id=?')
    .bind(context.appProfileId).first<PollSource>()
  if (previous && (previous.binding_id !== context.bindingId || previous.instance_id !== context.instanceId ||
      previous.platform_user_id !== context.platformUserId || previous.device_id !== context.deviceId ||
      previous.local_user_key !== context.localUserKey || previous.local_email !== context.localEmail.toLowerCase() ||
      previous.base_url !== context.baseUrl)) throw new PushError(409, '请刷新云端代查登录标识')
  await verifyOwner(context, body.mailboxToken)
  const cursor = previous ? previous.cursor_email_id : (await mailList(context, body.mailboxToken))[0]?.emailId || '0'
  const tokenHash = await hash(body.mailboxToken)
  const encrypted = await encryptToken(key, context, body.mailboxToken)
  const now = Date.now()
  const version = crypto.randomUUID()
  const stmt = env.DB.prepare(`INSERT INTO push_poll_source
    (app_profile_id,binding_id,instance_id,platform_user_id,device_id,local_user_key,local_email,base_url,
     encrypted_token,token_hash,source_version,cursor_email_id,status,expires_at,next_poll_at,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,'ACTIVE',MIN(?,(SELECT expires_at FROM push_device WHERE app_profile_id=?)),?,?,?
    WHERE ${REGISTRATION_GUARD}
    ON CONFLICT(app_profile_id) DO UPDATE SET encrypted_token=excluded.encrypted_token,
      token_hash=excluded.token_hash,source_version=excluded.source_version,status='ACTIVE',expires_at=excluded.expires_at,
      next_poll_at=MIN(push_poll_source.next_poll_at,excluded.next_poll_at),lease_id=NULL,lease_until=0,failures=0,
      updated_at=excluded.updated_at,last_error_code=''
    WHERE push_poll_source.source_version=?`)
    .bind(context.appProfileId, context.bindingId, context.instanceId, context.platformUserId, context.deviceId,
      context.localUserKey, context.localEmail.toLowerCase(), context.baseUrl, encrypted, tokenHash, version, cursor,
      now + 30 * DAY_MS, context.appProfileId, now + 60000, now, now,
      context.appProfileId, context.deviceId, context.platformUserId, context.bindingId, context.localUserKey,
      context.localEmail.toLowerCase(), now, context.instanceId, context.baseUrl,
      context.deviceUpdatedAt ?? null, context.deviceUpdatedAt ?? null, previous?.source_version || '')
  return { persistStatements: [stmt], sourceVersion: version, previousSourceVersion: previous?.source_version ?? null }
}

const SOURCE_VALID = `EXISTS (SELECT 1 FROM push_device d
  JOIN instance_binding b ON b.binding_id=d.binding_id JOIN platform_user p ON p.platform_user_id=d.platform_user_id
  JOIN mail_instance i ON i.instance_id=b.instance_id
  WHERE d.app_profile_id=s.app_profile_id AND d.binding_id=s.binding_id AND d.platform_user_id=s.platform_user_id
    AND d.device_id=s.device_id AND d.local_user_key=s.local_user_key AND d.local_email=s.local_email
    AND d.status='ACTIVE' AND d.expires_at>? AND b.platform_user_id=s.platform_user_id
    AND b.local_user_key=s.local_user_key AND lower(b.local_email)=s.local_email
    AND b.instance_id=s.instance_id AND b.status='ACTIVE' AND p.status='ACTIVE' AND i.status='ACTIVE'
    AND i.api_base_url=s.base_url)`

async function stillCurrent(env: PollEnv, source: PollSource): Promise<boolean> {
  const now = Date.now()
  return !!await env.DB.prepare(`SELECT 1 FROM push_poll_source s WHERE s.app_profile_id=? AND s.source_version=?
    AND s.lease_id=? AND s.status='ACTIVE' AND s.lease_until>? AND s.expires_at>? AND ${SOURCE_VALID}`)
    .bind(source.app_profile_id, source.source_version, source.lease_id, now, now, now).first()
}

async function advance(env: PollEnv, source: PollSource, emailId: string): Promise<boolean> {
  const now = Date.now()
  const result = await env.DB.prepare(`UPDATE push_poll_source AS s SET cursor_email_id=?,updated_at=?
    WHERE app_profile_id=? AND source_version=? AND lease_id=? AND status='ACTIVE' AND lease_until>?
      AND expires_at>? AND ${SOURCE_VALID}`)
    .bind(emailId, now, source.app_profile_id, source.source_version, source.lease_id, now, now, now).run()
  return result.meta.changes > 0
}

async function observedTime(env: PollEnv, source: PollSource, mail: PollMail): Promise<number | null> {
  const now = Date.now()
  await env.DB.prepare(`INSERT INTO push_poll_seen(instance_id,local_user_key,email_id,received_at,expires_at)
    SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM push_poll_source s WHERE s.app_profile_id=?
      AND s.source_version=? AND s.lease_id=? AND s.status='ACTIVE' AND s.lease_until>? AND s.expires_at>?
      AND ${SOURCE_VALID}) ON CONFLICT(instance_id,local_user_key,email_id) DO NOTHING`)
    .bind(source.instance_id, source.local_user_key, mail.emailId, mail.receivedAt, now + 7 * DAY_MS,
      source.app_profile_id, source.source_version, source.lease_id, now, now, now).run()
  const row = await env.DB.prepare(`SELECT received_at FROM push_poll_seen WHERE instance_id=? AND local_user_key=? AND email_id=?`)
    .bind(source.instance_id, source.local_user_key, mail.emailId).first<{ received_at: number }>()
  return row?.received_at ?? null
}

async function pollOne(env: PollEnv, source: PollSource, key: CryptoKey, enqueue: PollEnqueue,
  wakeKey = '', budget: PollBudget = createPollBudget()): Promise<void> {
  let failed = false
  let authRequired = false
  let completed = false
  let succeeded = false
  let errorCode = ''
  try {
    const token = await decryptToken(key, source)
    const context = sourceContext(source)
    if (!await stillCurrent(env, source)) return
    await verifyOwner(context, token, budget.deadline)
    if (!await stillCurrent(env, source)) return
    const mails = await mailList(context, token, source.cursor_email_id, budget.deadline)
    succeeded = true
    let pending = false
    for (const mail of mails) {
      if (budget.remainingMails <= 0 || Date.now() >= budget.deadline) { pending = true; break }
      budget.remainingMails--
      if (!await stillCurrent(env, source)) return
      // A SAVING row may turn into RECEIVE later. Never jump over it, even if
      // later IDs are ready; this preserves an exactly resumable ascending scan.
      if (mail.pending) { pending = true; break }
      if (mail.notify) {
        const receivedAt = await observedTime(env, source, mail)
        if (receivedAt === null || !await stillCurrent(env, source)) return
        try {
          const accepted = await enqueue({ eventId: 'mail:' + mail.emailId, emailId: mail.emailId,
            localUserId: source.local_user_key, accountId: '0', receivedAt,
            sender: mail.sender, subject: mail.subject }, source.instance_id,
          { appProfileId: source.app_profile_id, sourceVersion: source.source_version, leaseId: source.lease_id })
          if (!accepted.accepted) throw new PushError(502, '推送事件暂未接收')
        } catch (error) {
          // An ID/identity conflict is terminal, not a license to overwrite a
          // previous owner's event. Other errors must leave this cursor intact.
          if (!(error instanceof PushError) || error.status !== 409) throw error
        }
      }
      if (!await advance(env, source, mail.emailId)) return
    }
    completed = !pending && mails.length < 20
  } catch (error) {
    failed = true
    authRequired = error instanceof PushError && (error.status === 401 || error.status === 403)
    errorCode = authRequired ? 'AUTH_REQUIRED' : error instanceof PushError && error.status === 422 ?
      'INVALID_RESPONSE' : 'TEMPORARY_FAILURE'
  } finally {
    const now = Date.now()
    const delay = failed ? Math.min(900000, 60000 * 2 ** Math.min(source.failures + 1, 4)) :
      wakeKey && !completed ? 5000 : 60000
    await env.DB.prepare(`UPDATE push_poll_source SET status=?,encrypted_token=CASE WHEN ?=1 THEN '' ELSE encrypted_token END,
      token_hash=CASE WHEN ?=1 THEN '' ELSE token_hash END,lease_id=NULL,lease_until=0,next_poll_at=?,
      failures=?,updated_at=?,last_wake_key=CASE WHEN ?=1 THEN ? ELSE last_wake_key END,
      last_success_at=CASE WHEN ?=1 THEN ? ELSE last_success_at END,last_error_code=?
      WHERE app_profile_id=? AND source_version=? AND lease_id=?`)
      .bind(authRequired ? 'AUTH_REQUIRED' : 'ACTIVE', authRequired ? 1 : 0, authRequired ? 1 : 0,
        now + delay, failed ? source.failures + 1 : 0, now, completed && wakeKey ? 1 : 0, wakeKey,
        succeeded && !failed ? 1 : 0, now, errorCode,
        source.app_profile_id, source.source_version, source.lease_id).run()
  }
}

export async function pollMailboxes(env: PollEnv, enqueue: PollEnqueue,
  budget: PollBudget = createPollBudget()): Promise<void> {
  if (!env.PUSH_POLL_KEY) return
  const key = await encryptionKey(env)
  const now = Date.now()
  // One bounded scheduler slice globally per minute, including overlapping
  // cron executions. Crashes recover at the next tick with persisted cursors.
  const tick = await env.DB.prepare(`INSERT INTO push_poll_tick(singleton,minute) VALUES(1,?)
    ON CONFLICT(singleton) DO UPDATE SET minute=excluded.minute WHERE push_poll_tick.minute<excluded.minute
    RETURNING minute`).bind(Math.floor(now / 60000)).first()
  if (!tick) return
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM push_poll_source WHERE app_profile_id IN
      (SELECT s.app_profile_id FROM push_poll_source s WHERE s.expires_at<=? OR NOT ${SOURCE_VALID} LIMIT 50)`)
      .bind(now, now),
    env.DB.prepare(`DELETE FROM push_poll_seen WHERE rowid IN
      (SELECT rowid FROM push_poll_seen WHERE expires_at<=? ORDER BY expires_at LIMIT 100)`).bind(now)
  ])
  // Refill small batches within one shared deadline instead of stopping after
  // one fixed ten-row snapshot. Oldest due sources retain priority across ticks.
  while (budget.remainingSources > 0 && budget.remainingMails > 0 && Date.now() < budget.deadline) {
    const dueAt = Date.now()
    const due = await env.DB.prepare(`SELECT app_profile_id FROM push_poll_source s WHERE status='ACTIVE'
      AND next_poll_at<=? AND lease_until<=? AND expires_at>? AND ${SOURCE_VALID}
      ORDER BY next_poll_at,app_profile_id LIMIT ?`)
      .bind(dueAt, dueAt, dueAt, dueAt, Math.min(2, budget.remainingSources)).all<{ app_profile_id: string }>()
    if (due.results.length === 0) break
    budget.remainingSources -= due.results.length
    await Promise.all(due.results.map(async item => {
      const claimedAt = Date.now()
      const source = await env.DB.prepare(`UPDATE push_poll_source AS s SET lease_id=?,lease_until=?
        WHERE app_profile_id=? AND status='ACTIVE' AND next_poll_at<=? AND lease_until<=? AND expires_at>?
          AND ${SOURCE_VALID} RETURNING *`)
        .bind(crypto.randomUUID(), claimedAt + 45000, item.app_profile_id, claimedAt, claimedAt, claimedAt, claimedAt)
        .first<PollSource>()
      if (source) await pollOne(env, source, key, enqueue, '', budget)
    }))
  }
}

interface PollWake {
  instance_id: string; wake_id: string; generation: number; requested_at: number
  next_attempt_at: number; lease_id: string; lease_until: number
}

const WAKE_CONFIG_VALID = `EXISTS(SELECT 1 FROM push_webhook_config c
  JOIN mail_instance i ON i.instance_id=c.instance_id AND i.status='ACTIVE'
  WHERE c.instance_id=push_webhook_wake.instance_id AND c.status='ACTIVE' AND c.api_base_url=i.api_base_url)`

async function claimWakeSlice(env: PollEnv, instanceId: string, now: number): Promise<boolean> {
  // Shared by immediate webhook calls and cron. Bursts may update the durable
  // generation but cannot amplify mailbox reads beyond one slice per 5s/instance.
  const window = Math.floor(now / 5000)
  return !!await env.DB.prepare(`INSERT INTO push_rate_limit(rate_key,window_start,hits,expires_at)
    VALUES(?,?,1,?) ON CONFLICT(rate_key) DO UPDATE SET window_start=excluded.window_start,hits=1,
      expires_at=excluded.expires_at WHERE push_rate_limit.window_start<>excluded.window_start RETURNING hits`)
    .bind('poll-wake:' + instanceId, window, now + 120000).first()
}

/** A webhook is only a wake signal. It never supplies mailbox/user/message data.
 * Immediate callers pass the authenticated instanceId; cron omits it to resume
 * durable leftovers. The enqueue callback must enforce PollSourceGuard atomically.
 */
export async function pollMailboxWakes(env: PollEnv, enqueue: PollEnqueue, instanceId?: string,
  budget: PollBudget = createPollBudget()): Promise<void> {
  if (!env.PUSH_POLL_KEY) return
  if (instanceId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(instanceId)) {
    throw new PushError(400, '推送实例标识无效')
  }
  const key = await encryptionKey(env)
  const started = Date.now()
  const wakes = await env.DB.prepare(`SELECT w.instance_id FROM push_webhook_wake w
    JOIN mail_instance i ON i.instance_id=w.instance_id AND i.status='ACTIVE'
    JOIN push_webhook_config c ON c.instance_id=w.instance_id AND c.status='ACTIVE' AND c.api_base_url=i.api_base_url
    WHERE w.next_attempt_at<=? AND w.lease_until<=? AND (? IS NULL OR w.instance_id=?)
    ORDER BY w.next_attempt_at,w.requested_at LIMIT 10`)
    .bind(started, started, instanceId ?? null, instanceId ?? null).all<{ instance_id: string }>()
  for (let wakeIndex = 0; wakeIndex < wakes.results.length; wakeIndex++) {
    const item = wakes.results[wakeIndex]
    if (budget.remainingSources <= 0 || budget.remainingMails <= 0 || Date.now() >= budget.deadline) break
    const now = Date.now()
    const wake = await env.DB.prepare(`UPDATE push_webhook_wake SET lease_id=?,lease_until=?
      WHERE instance_id=? AND next_attempt_at<=? AND lease_until<=? AND ${WAKE_CONFIG_VALID} RETURNING *`)
      .bind(crypto.randomUUID(), now + 45000, item.instance_id, now, now).first<PollWake>()
    if (!wake) continue
    let nextAttempt = now + 5000
    try {
      if (!await claimWakeSlice(env, wake.instance_id, now)) {
        nextAttempt = (Math.floor(now / 5000) + 1) * 5000
        continue
      }
      const wakeKey = wake.wake_id + ':' + wake.generation
      const slice = Math.min(budget.remainingSources,
        Math.max(2, Math.floor(budget.remainingSources / (wakes.results.length - wakeIndex))))
      const sources = await env.DB.prepare(`SELECT s.app_profile_id FROM push_poll_source s
        WHERE s.instance_id=? AND s.last_wake_key<>? AND s.status='ACTIVE'
          AND (s.failures=0 OR s.next_poll_at<=?) AND s.lease_until<=? AND s.expires_at>? AND ${SOURCE_VALID}
        ORDER BY s.next_poll_at,s.app_profile_id LIMIT ?`)
        .bind(wake.instance_id, wakeKey, now, now, now, now, slice).all<{ app_profile_id: string }>()
      for (let index = 0; index < sources.results.length; index += 2) {
        if (budget.remainingMails <= 0 || Date.now() >= budget.deadline) break
        const batch = sources.results.slice(index, index + 2)
        budget.remainingSources -= batch.length
        await Promise.all(batch.map(async candidate => {
          const claimedAt = Date.now()
          const source = await env.DB.prepare(`UPDATE push_poll_source AS s SET lease_id=?,lease_until=?
            WHERE s.app_profile_id=? AND s.last_wake_key<>? AND s.status='ACTIVE'
              AND (s.failures=0 OR s.next_poll_at<=?) AND s.lease_until<=? AND s.expires_at>? AND ${SOURCE_VALID}
              AND EXISTS(SELECT 1 FROM push_webhook_wake w WHERE w.instance_id=s.instance_id AND w.wake_id=?
                AND w.generation=? AND w.lease_id=? AND w.lease_until>?
                AND EXISTS(SELECT 1 FROM push_webhook_config c JOIN mail_instance i ON i.instance_id=c.instance_id
                  WHERE c.instance_id=w.instance_id AND c.status='ACTIVE' AND i.status='ACTIVE'
                    AND c.api_base_url=i.api_base_url)) RETURNING *`)
            .bind('wake:' + crypto.randomUUID(), claimedAt + 45000, candidate.app_profile_id, wakeKey,
              claimedAt, claimedAt, claimedAt, claimedAt, wake.wake_id, wake.generation, wake.lease_id, claimedAt)
            .first<PollSource>()
          if (source) await pollOne(env, source, key, enqueue, wakeKey, budget)
        }))
      }
      const remainingAt = Date.now()
      const pending = await env.DB.prepare(`SELECT COUNT(*) AS remaining,
        MIN(CASE WHEN s.lease_until>? THEN s.lease_until
          WHEN s.failures>0 AND s.next_poll_at>? THEN s.next_poll_at ELSE ? END) AS retry_at
        FROM push_poll_source s WHERE s.instance_id=? AND s.last_wake_key<>? AND s.status='ACTIVE'
          AND s.expires_at>? AND ${SOURCE_VALID}`)
        .bind(remainingAt, remainingAt, remainingAt + 5000, wake.instance_id, wakeKey, remainingAt, remainingAt)
        .first<{ remaining: number; retry_at: number | null }>()
      if (pending?.remaining === 0) {
        // A webhook arriving during the scan increments generation. Never delete
        // that newer wake, even when every source finished the previous one.
        await env.DB.prepare(`DELETE FROM push_webhook_wake WHERE instance_id=? AND wake_id=? AND generation=? AND lease_id=?`)
          .bind(wake.instance_id, wake.wake_id, wake.generation, wake.lease_id).run()
      } else nextAttempt = Math.max(remainingAt + 5000, pending?.retry_at ?? remainingAt + 5000)
    } finally {
      // Preserve a newer generation's due time while releasing only our lease.
      await env.DB.prepare(`UPDATE push_webhook_wake SET lease_id=NULL,lease_until=0,
        next_attempt_at=CASE WHEN wake_id=? AND generation=? THEN ? ELSE MIN(next_attempt_at,?) END
        WHERE instance_id=? AND lease_id=?`)
        .bind(wake.wake_id, wake.generation, nextAttempt, Date.now(), wake.instance_id, wake.lease_id).run()
    }
  }
}
