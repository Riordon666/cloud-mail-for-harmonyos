import assert from 'node:assert/strict'
import test from 'node:test'
import { boundedJson, decimalId, equalSecret, parseMailEvent, previewText } from '../src/push-common.ts'
import { classifyHuaweiResponse, createHuaweiAuthorization, notificationPayload } from '../src/huawei-push.ts'

test('push policy keeps decimal identifiers exact and rejects unsafe JSON numbers and extra content', () => {
  assert.equal(decimalId('9007199254740993'), '9007199254740993')
  assert.throws(() => decimalId(9007199254740993))
  assert.throws(() => decimalId('01'))
  const event = { eventId: 'mail:17', emailId: '17', accountId: '8', localUserId: '3', receivedAt: 1700000000000 }
  assert.deepEqual(parseMailEvent(event, event.receivedAt), { ...event, sender: '', subject: '' })
  assert.throws(() => parseMailEvent({ ...event, title: 'private' }, event.receivedAt))
  assert.throws(() => parseMailEvent({ ...event, eventId: 'arbitrary-id' }, event.receivedAt))
  assert.throws(() => parseMailEvent(event, event.receivedAt - 300001))
  for (const extra of [{ sender: null }, { subject: 1 }, { body: 'private' }, { code: '123456' }, { attachments: [] }]) {
    assert.throws(() => parseMailEvent({ ...event, ...extra }, event.receivedAt))
  }
})

test('push body bound applies to streamed JSON without Content-Length', async () => {
  let cancelled = false
  const stream = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(9000)) },
    cancel() { cancelled = true } })
  await assert.rejects(boundedJson(new Response(stream)), error => error.status === 413)
  assert.equal(cancelled, true)
  for (const body of ['null', '[]', 'true']) {
    await assert.rejects(boundedJson(new Response(body)), error => error.status === 400)
  }
})

test('push secret comparison and expected project validation fail closed', async () => {
  assert.equal(await equalSecret('synthetic-same-secret', 'synthetic-same-secret'), true)
  assert.equal(await equalSecret('synthetic-one-secret', 'synthetic-other-secret'), false)
  await assert.rejects(createHuaweiAuthorization(JSON.stringify({ project_id: '123', key_id: 'k',
    sub_account: 'synthetic', private_key: '-----BEGIN PRIVATE KEY-----invalid-----END PRIVATE KEY-----' })))
})

test('Huawei response classification separates token failures, auth/rights failures and retriable outages', () => {
  assert.deepEqual(classifyHuaweiResponse(200, { code: '80000000' }), { kind: 'sent', code: '80000000' })
  for (const code of ['80200001', '80300002', '80300007', '80100003']) {
    assert.equal(classifyHuaweiResponse(400, { code }).kind, 'failed')
  }
  assert.equal(classifyHuaweiResponse(200, { code: '80300007',
    msg: JSON.stringify({ illegalTokens: { tokenFormatError: ['synthetic'] } }) }).kind, 'invalid')
  assert.equal(classifyHuaweiResponse(200, { code: '80300007',
    msg: JSON.stringify({ illegalTokens: { noRight: ['synthetic'] } }) }).kind, 'failed')
  assert.equal(classifyHuaweiResponse(503, { code: '81000001' }).kind, 'retry')
  assert.equal(classifyHuaweiResponse(429, {}).kind, 'retry')
})

test('notification identifiers are deterministic 31-bit raw digest values and payload contains no mail content', async () => {
  const target = { app_profile_id: 'synthetic-profile-123456789', push_token: 'synthetic-token', local_email: 'owner@test.invalid',
    event_id: 'mail:17', email_id: '17', account_id: '8', expires_at: Date.now() + 60000,
    instance_id: 'riordon-cloud-mail', show_preview: 1, sender: '', subject: '' }
  const payload = await notificationPayload(target)
  const again = await notificationPayload(target)
  const notice = payload.payload.notification
  const digest = Buffer.from(notice.appMessageId, 'base64url')
  assert.equal(notice.notifyId, digest.readUInt32BE(0) & 0x7fffffff)
  assert.equal(notice.notifyId, again.payload.notification.notifyId)
  assert.match(notice.appMessageId, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(notice.profileId, target.app_profile_id)
  assert.equal(payload.pushOptions.ttl <= 60, true)
  assert.equal('subject' in notice, false)
  assert.equal('sender' in notice, false)
})

test('preview normalization strips markup, controls and bidi spoofing while retaining Unicode code points', () => {
  assert.equal(previewText('<b>Alice</b>\r\n\u202e\u2066 hello\u0000world', 80), 'Alice hello world')
  assert.equal(previewText('😀'.repeat(170), 160), '😀'.repeat(160))
  assert.equal(previewText('e\u0301', 80), 'é')
  assert.equal(previewText(undefined, 80), '')
})

test('preview opt-out, missing data and expired data always use generic notification text', async () => {
  const now = Date.now()
  const target = { app_profile_id: 'synthetic-profile-123456789', push_token: 'synthetic-token', local_email: 'owner@test.invalid',
    event_id: 'mail:17', email_id: '17', account_id: '8', expires_at: now + 60000,
    instance_id: 'other-instance', show_preview: 1, sender: 'Alice', subject: 'Project update' }
  const notice = (await notificationPayload(target, now)).payload.notification
  assert.equal(notice.title, 'Alice')
  assert.equal(notice.body, 'Project update')
  assert.equal(notice.clickAction.data.pushInstanceId, 'other-instance')
  const inbox = (await notificationPayload({ ...target, account_id: '0' }, now)).payload.notification
  assert.equal(inbox.clickAction.data.pushOpenMode, 'inbox')
  assert.equal(notice.clickAction.data.pushOpenMode, 'detail')
  for (const change of [{ show_preview: 0 }, { expires_at: now }, { sender: '', subject: '' }]) {
    const hidden = (await notificationPayload({ ...target, ...change }, now)).payload.notification
    assert.equal(hidden.title, '云笺集')
    assert.equal(hidden.body, '您有一封新邮件，请打开应用查看')
  }
})
