export const PUSH_ANCHOR_ID = 'riordon-cloud-mail'
export const DAY_MS = 86400000
export const DEVICE_TTL_MS = 30 * DAY_MS

export class PushError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

export function objectValue(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new PushError(400, '无效的推送请求')
  }
  return value as Record<string, unknown>
}

export function onlyKeys(body: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new PushError(400, '推送请求字段无效')
}

// Bound declared AND streamed sizes; neither Content-Length nor JSON parsing
// alone protects the Worker from a chunked oversized request/response.
export async function boundedJson(source: Request | Response, maximum = 8192): Promise<Record<string, unknown>> {
  if (Number(source.headers.get('Content-Length') || 0) > maximum || !source.body) {
    await source.body?.cancel()
    throw new PushError(413, '推送请求过大或为空')
  }
  const reader = source.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let length = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      length += part.value.byteLength
      if (length > maximum) {
        await reader.cancel()
        throw new PushError(413, '推送请求过大')
      }
      text += decoder.decode(part.value, { stream: true })
    }
    text += decoder.decode()
    return objectValue(JSON.parse(text))
  } catch (error) {
    if (error instanceof PushError) throw error
    throw new PushError(400, '无效的推送请求')
  } finally { reader.releaseLock() }
}

export function opaqueId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(value)) {
    throw new PushError(400, '推送设备标识无效')
  }
  return value
}

export function decimalId(value: unknown): string {
  const result = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  if (typeof result !== 'string' || !/^[1-9][0-9]{0,19}$/.test(result)) {
    throw new PushError(400, '推送邮件标识无效')
  }
  return result
}

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export async function hash(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

export async function equalSecret(first: string, second: string): Promise<boolean> {
  const [a, b] = await Promise.all([first, second].map(value =>
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
  // Native WebCrypto HMAC verification is constant-time and is supported both
  // by workerd and the Node regression harness (unlike the Workers extension).
  const key = await crypto.subtle.importKey('raw', new Uint8Array(32), { name: 'HMAC', hash: 'SHA-256' }, false,
    ['sign', 'verify'])
  return crypto.subtle.verify('HMAC', key, await crypto.subtle.sign('HMAC', key, a), b)
}

export interface MailPushEvent {
  eventId: string
  localUserId: string
  accountId: string
  emailId: string
  receivedAt: number
  sender: string
  subject: string
}

// Notification text is never HTML and never includes message bodies. Remove
// control/bidi formatting so an untrusted sender cannot spoof notification UI.
export function previewText(value: unknown, maximum: number): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new PushError(400, '推送预览字段无效')
  const text = value.slice(0, 8192).normalize('NFC')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ').trim()
  return Array.from(text).slice(0, maximum).join('')
}

export function parseMailEvent(body: Record<string, unknown>, now = Date.now()): MailPushEvent {
  onlyKeys(body, ['eventId', 'localUserId', 'accountId', 'emailId', 'receivedAt', 'sender', 'subject'])
  const emailId = decimalId(body.emailId)
  if (body.eventId !== 'mail:' + emailId || typeof body.receivedAt !== 'number' ||
    !Number.isSafeInteger(body.receivedAt) || body.receivedAt < 1 || body.receivedAt > now + 300000) {
    throw new PushError(400, '推送事件无效')
  }
  return { eventId: body.eventId, localUserId: decimalId(body.localUserId),
    accountId: decimalId(body.accountId), emailId, receivedAt: body.receivedAt,
    sender: previewText(body.sender, 80), subject: previewText(body.subject, 160) }
}
