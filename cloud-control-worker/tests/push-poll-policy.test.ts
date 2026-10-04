import assert from 'node:assert/strict'
import test from 'node:test'
import { safePollBaseUrl } from '../src/push-poll.ts'

test('poll accepts only registered HTTPS DNS origins without URL credentials, query, fragment or private hosts', () => {
  for (const url of ['http://mail.example.com/api', 'https://localhost/api', 'https://127.0.0.1/api',
    'https://127.1/api', 'https://2130706433/api', 'https://[::1]/api', 'https://[2001:db8::1]/api',
    'https://user:password@mail.example.com/api', 'https://mail.example.com/api?token=bad',
    'https://mail.example.com/api#secret', 'https://mail.example.com:8080/api', 'https://router.local/api',
    'https://metadata.internal/api', 'https://mail.example.com./api']) {
    assert.throws(() => safePollBaseUrl(url), { status: 422 })
  }
  assert.equal(safePollBaseUrl('https://mail.example.com/api/'), 'https://mail.example.com/api')
})
