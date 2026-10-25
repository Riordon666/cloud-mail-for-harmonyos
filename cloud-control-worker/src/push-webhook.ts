import { base64url, equalSecret, hash, PushError } from './push-common.ts'

export interface WebhookEnv { DB: D1Database }
interface InstanceRow { instance_id: string; api_base_url: string; status: string }
interface ConfigurationRow { instance_id: string; api_base_url: string; token_hash: string | null
  status: string; created_at: number; updated_at: number }
const WEBHOOK_PATH = '/v1/push/webhook'
const ADMIN_GUARD = `EXISTS (SELECT 1 FROM platform_user WHERE platform_user_id=?
  AND platform_role='SUPER_ADMIN' AND status='ACTIVE')`

function validInstanceId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new PushError(400, '邮箱服务标识无效')
  return value
}

async function managedInstance(env: WebhookEnv, userId: number, instanceId: string): Promise<InstanceRow> {
  validInstanceId(instanceId)
  const admin = await env.DB.prepare(`SELECT 1 FROM platform_user WHERE platform_user_id=?
    AND platform_role='SUPER_ADMIN' AND status='ACTIVE'`).bind(userId).first()
  if (!admin) throw new PushError(403, '仅平台超级管理员可管理 Webhook')
  const instance = await env.DB.prepare('SELECT instance_id,api_base_url,status FROM mail_instance WHERE instance_id=?')
    .bind(instanceId).first<InstanceRow>()
  if (!instance) throw new PushError(404, '邮箱服务不存在')
  return instance
}

export async function getWebhookConfiguration(env: WebhookEnv, userId: number, instanceId: string) {
  const instance = await managedInstance(env, userId, instanceId)
  const config = await env.DB.prepare(`SELECT instance_id,api_base_url,status,created_at,updated_at
    FROM push_webhook_config WHERE instance_id=?`).bind(instanceId).first<Omit<ConfigurationRow, 'token_hash'>>()
  const now = Date.now()
  const health = await env.DB.prepare(`SELECT SUM(CASE WHEN s.status='ACTIVE' AND
      (s.next_poll_at<=? OR EXISTS(SELECT 1 FROM push_webhook_wake w
        WHERE w.instance_id=s.instance_id AND s.last_wake_key<>w.wake_id||':'||w.generation))
      THEN 1 ELSE 0 END) AS pending_sources,
    MIN(CASE WHEN s.status='ACTIVE' THEN s.next_poll_at END) AS next_retry_at,MAX(s.last_success_at) AS last_success_at,
    SUM(CASE WHEN s.status='AUTH_REQUIRED' THEN 1 ELSE 0 END) AS auth_required
    FROM push_poll_source s JOIN push_device d ON d.app_profile_id=s.app_profile_id
    WHERE s.instance_id=? AND s.expires_at>? AND d.status='ACTIVE' AND d.expires_at>?`)
    .bind(now, instanceId, now, now).first<{ pending_sources: number | null; next_retry_at: number | null;
      last_success_at: number | null; auth_required: number | null }>()
  const wake = await env.DB.prepare(`SELECT COALESCE(NULLIF(first_requested_at,0),requested_at) AS requested_at,
    next_attempt_at FROM push_webhook_wake WHERE instance_id=?`)
    .bind(instanceId).first<{ requested_at: number; next_attempt_at: number }>()
  return { instanceId, webhookPath: WEBHOOK_PATH, authorizationHeader: 'Authorization', mode: 'wake_only',
    enabled: instance.status === 'ACTIVE' && config?.status === 'ACTIVE' && config.api_base_url === instance.api_base_url,
    status: config?.status || 'UNCONFIGURED', createdAt: config?.created_at || null, updatedAt: config?.updated_at || null,
    pendingSources: health?.pending_sources ?? 0, authorizationRequired: health?.auth_required ?? 0,
    lastSuccessAt: health?.last_success_at ?? 0, nextRetryAt: wake?.next_attempt_at ?? health?.next_retry_at ?? 0,
    waitingSince: wake?.requested_at ?? 0, checkedAt: now }
}

export async function rotateWebhookConfiguration(env: WebhookEnv, userId: number, instanceId: string) {
  const instance = await managedInstance(env, userId, instanceId)
  if (instance.status !== 'ACTIVE') throw new PushError(409, '请先启用邮箱服务')
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const tokenHash = await hash(secret)
  const now = Date.now()
  const changes = await env.DB.batch([
    env.DB.prepare(`INSERT INTO push_webhook_config
      (instance_id,api_base_url,token_hash,status,created_by,updated_by,created_at,updated_at)
      SELECT ?,?,?,'ACTIVE',?,?,?,? WHERE ${ADMIN_GUARD}
        AND EXISTS (SELECT 1 FROM mail_instance WHERE instance_id=? AND api_base_url=? AND status='ACTIVE')
      ON CONFLICT(instance_id) DO UPDATE SET api_base_url=excluded.api_base_url,token_hash=excluded.token_hash,
        status='ACTIVE',updated_by=excluded.updated_by,updated_at=excluded.updated_at RETURNING instance_id`)
      .bind(instanceId, instance.api_base_url, tokenHash, userId, userId, now, now,
        userId, instanceId, instance.api_base_url),
    env.DB.prepare(`DELETE FROM push_webhook_wake WHERE instance_id=? AND EXISTS
      (SELECT 1 FROM push_webhook_config WHERE instance_id=? AND token_hash=?)`)
      .bind(instanceId, instanceId, tokenHash),
    env.DB.prepare(`INSERT INTO platform_audit_log(platform_user_id,instance_id,action,detail)
      SELECT ?,?,'PUSH_WEBHOOK_ROTATE','' WHERE ${ADMIN_GUARD}
        AND EXISTS (SELECT 1 FROM push_webhook_config WHERE instance_id=? AND token_hash=?)`)
      .bind(userId, instanceId, userId, instanceId, tokenHash)
  ])
  if (changes[0].results.length !== 1) throw new PushError(409, 'Webhook 配置已变化，请重试')
  // This is the only response containing the raw key. Never persist or log it.
  return { ...await getWebhookConfiguration(env, userId, instanceId), secret }
}

export async function disableWebhookConfiguration(env: WebhookEnv, userId: number, instanceId: string) {
  await managedInstance(env, userId, instanceId)
  await env.DB.batch([
    env.DB.prepare(`UPDATE push_webhook_config SET status='DISABLED',token_hash=NULL,updated_by=?,updated_at=?
      WHERE instance_id=? AND ${ADMIN_GUARD}`).bind(userId, Date.now(), instanceId, userId),
    env.DB.prepare(`DELETE FROM push_webhook_wake WHERE instance_id=? AND ${ADMIN_GUARD}`).bind(instanceId, userId),
    env.DB.prepare(`INSERT INTO platform_audit_log(platform_user_id,instance_id,action,detail)
      SELECT ?,?,'PUSH_WEBHOOK_DISABLE','' WHERE ${ADMIN_GUARD}
        AND EXISTS (SELECT 1 FROM push_webhook_config WHERE instance_id=? AND status='DISABLED')`)
      .bind(userId, instanceId, userId, instanceId)
  ])
  return getWebhookConfiguration(env, userId, instanceId)
}

async function rateLimit(env: WebhookEnv, instanceId: string): Promise<void> {
  // One row per provisioned instance, never per attacker-supplied IP/token.
  const minute = Math.floor(Date.now() / 60000)
  const result = await env.DB.prepare(`INSERT INTO push_webhook_rate(instance_id,window_start,hits)
    VALUES(?,?,1) ON CONFLICT(instance_id) DO UPDATE SET
      hits=CASE WHEN push_webhook_rate.window_start=excluded.window_start THEN push_webhook_rate.hits+1 ELSE 1 END,
      window_start=excluded.window_start
    WHERE push_webhook_rate.window_start<>excluded.window_start OR push_webhook_rate.hits<60
    RETURNING hits`).bind(instanceId, minute).first()
  if (!result) throw new PushError(429, 'Webhook 请求过于频繁，请稍后重试')
}

export async function acceptWebhook(request: Request, env: WebhookEnv,
  instanceId?: string): Promise<{ accepted: true; instanceId: string }> {
  // Cloud Mail 3.3 sends bodies, subjects and extracted codes by default. We do
  // not read, parse, buffer or log any of that data, even for malformed requests.
  try { await request.body?.cancel() } catch { /* Discard only; no diagnostic contents. */ }
  if (request.method !== 'POST') throw new PushError(405, '仅支持 POST Webhook')
  if (instanceId !== undefined) validInstanceId(instanceId)
  const authorization = request.headers.get('Authorization') || ''
  if (!/^[A-Za-z0-9_-]{43}$/.test(authorization)) throw new PushError(401, 'Webhook 认证失败')
  const tokenHash = await hash(authorization)
  const config = await env.DB.prepare(`SELECT c.instance_id,c.api_base_url,c.token_hash,c.status,c.created_at,c.updated_at
    FROM push_webhook_config c JOIN mail_instance i ON i.instance_id=c.instance_id
    WHERE c.token_hash=? AND c.status='ACTIVE' AND i.status='ACTIVE' AND i.api_base_url=c.api_base_url`)
    .bind(tokenHash).first<ConfigurationRow>()
  const equal = await equalSecret(tokenHash, config?.token_hash || 'no-active-webhook-key')
  if (!config || !equal || (instanceId !== undefined && instanceId !== config.instance_id)) {
    throw new PushError(401, 'Webhook 认证失败')
  }
  await rateLimit(env, config.instance_id)
  const now = Date.now()
  const wake = await env.DB.prepare(`INSERT INTO push_webhook_wake
    (instance_id,wake_id,generation,requested_at,next_attempt_at,lease_id,lease_until,first_requested_at)
    SELECT ?,?,1,?,?,NULL,0,? WHERE EXISTS (SELECT 1 FROM push_webhook_config c
      JOIN mail_instance i ON i.instance_id=c.instance_id WHERE c.instance_id=? AND c.token_hash=?
        AND c.status='ACTIVE' AND i.status='ACTIVE' AND i.api_base_url=c.api_base_url)
    ON CONFLICT(instance_id) DO UPDATE SET generation=push_webhook_wake.generation+1,
      requested_at=MAX(push_webhook_wake.requested_at+1,excluded.requested_at),
      next_attempt_at=MIN(push_webhook_wake.next_attempt_at,excluded.next_attempt_at)
    RETURNING instance_id`).bind(config.instance_id, crypto.randomUUID(), now, now, now, config.instance_id, tokenHash).first()
  if (!wake) throw new PushError(401, 'Webhook 认证失败')
  // The router can now immediately ACK and use ctx.waitUntil for the bounded
  // polling wake drain. Cron will also retry this durable wake after a crash.
  return { accepted: true, instanceId: config.instance_id }
}
