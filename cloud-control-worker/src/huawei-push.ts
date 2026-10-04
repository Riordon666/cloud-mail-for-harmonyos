import { base64url, boundedJson, hash, objectValue, previewText } from './push-common.ts'

interface ServiceAccount { projectId: string; keyId: string; issuer: string; privateKey: string }
export const HUAWEI_PUSH_PROJECT_ID = '101653523864578710'
export interface PushTarget {
  app_profile_id: string
  push_token: string
  local_email: string
  event_id: string
  email_id: string
  account_id: string
  instance_id: string
  show_preview: number
  sender: string
  subject: string
  expires_at: number
}
export type HuaweiResult = { kind: 'sent' | 'invalid' | 'retry' | 'failed'; code: string }

function serviceAccount(secret: string): ServiceAccount {
  // This receives only the Worker secret, never a filesystem path or client data.
  if (secret.length > 32768) throw new Error('push_configuration')
  const parsed = objectValue(JSON.parse(secret))
  const { project_id, key_id, sub_account, private_key } = parsed
  if (project_id !== HUAWEI_PUSH_PROJECT_ID ||
    typeof key_id !== 'string' || key_id.length < 1 || key_id.length > 256 ||
    typeof sub_account !== 'string' || sub_account.length < 1 || sub_account.length > 256 ||
    typeof private_key !== 'string' || !private_key.includes('-----BEGIN PRIVATE KEY-----')) {
    throw new Error('push_configuration')
  }
  return { projectId: project_id, keyId: key_id, issuer: sub_account, privateKey: private_key }
}

export async function createHuaweiAuthorization(secret: string, now = Date.now()): Promise<{ url: string; jwt: string }> {
  const account = serviceAccount(secret)
  const pem = account.privateKey.replace(/\\n/g, '\n').replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '').replace(/\s/g, '')
  const binary = atob(pem)
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', bytes, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign'])
  const issued = Math.floor(now / 1000)
  const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)))
  const input = encode({ kid: account.keyId, typ: 'JWT', alg: 'PS256' }) + '.' +
    encode({ aud: 'https://oauth-login.cloud.huawei.com/oauth2/v3/token', iss: account.issuer,
      iat: issued, exp: issued + 3600 })
  const signature = await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, key, new TextEncoder().encode(input))
  return { url: 'https://push-api.cloud.huawei.com/v3/' + account.projectId + '/messages:send',
    jwt: input + '.' + base64url(new Uint8Array(signature)) }
}

export async function notificationPayload(target: PushTarget, now = Date.now()) {
  // Stable across timeout/retry: Huawei appMessageId deduplicates for 24h;
  // notifyId additionally replaces, rather than proliferates, the same notice.
  const messageId = await hash(target.event_id + ':' + target.app_profile_id)
  const binary = atob(messageId.replace(/-/g, '+').replace(/_/g, '/') + '=')
  const bytes = Uint8Array.from(binary.slice(0, 4), character => character.charCodeAt(0))
  const notifyId = new DataView(bytes.buffer).getUint32(0) & 0x7fffffff
  const preview = target.show_preview === 1 && target.expires_at > now
  const title = preview ? previewText(target.sender, 80) || '云笺集' : '云笺集'
  const body = preview ? previewText(target.subject, 160) || '您有一封新邮件，请打开应用查看' : '您有一封新邮件，请打开应用查看'
  return {
    payload: { notification: { category: 'MAIL', title, body,
      profileId: target.app_profile_id, appMessageId: messageId, notifyId, foregroundShow: true,
      clickAction: { actionType: 0, data: { pushKind: 'new_mail', pushInstanceId: target.instance_id,
        pushOpenMode: target.account_id === '0' ? 'inbox' : 'detail',
        pushOwnerEmail: target.local_email, pushAccountId: target.account_id, pushEmailId: target.email_id,
        pushProfileId: target.app_profile_id } } } },
    target: { token: [target.push_token] },
    pushOptions: { ttl: Math.max(1, Math.min(3600, Math.floor((target.expires_at - now) / 1000))) }
  }
}

export function classifyHuaweiResponse(status: number, body: Record<string, unknown>): HuaweiResult {
  const code = typeof body.code === 'string' && /^\d{8}$/.test(body.code) ? body.code : 'bad_response'
  if (status === 200 && code === '80000000') return { kind: 'sent', code }
  // 80300007 also means missing rights/wrong project, NOT universally a dead
  // token. Invalidate only the documented token-format/platform reasons.
  if (code === '80300007' || code === '80100000') {
    try {
      const details = objectValue(JSON.parse(typeof body.msg === 'string' ? body.msg : '{}'))
      const invalid = objectValue(details.illegalTokens)
      if (Object.keys(invalid).some(key => key === 'tokenFormatError' || key === 'tokenPlatformNotSupport')) {
        return { kind: 'invalid', code }
      }
    } catch { /* malformed diagnostic remains a terminal provider failure */ }
  }
  if (status === 429 || status >= 500 || code === '81000001' || code === '80300029' ||
    code === '80200005' || code === 'bad_response') return { kind: 'retry', code }
  return { kind: 'failed', code }
}

export async function sendHuaweiPush(auth: { url: string; jwt: string }, target: PushTarget): Promise<HuaweiResult> {
  try {
    const response = await fetch(auth.url, { method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth.jwt, 'push-type': '0' },
      body: JSON.stringify(await notificationPayload(target)), signal: AbortSignal.timeout(5000) })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      return { kind: 'failed', code: 'redirect' }
    }
    return classifyHuaweiResponse(response.status, await boundedJson(response, 8192))
  } catch { return { kind: 'retry', code: 'transport' } }
}
