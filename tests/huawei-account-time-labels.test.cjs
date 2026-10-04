const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

test('Huawei account list distinguishes platform sign-in from legacy binding and revalidation', () => {
  const source = fs.readFileSync(path.join(__dirname,
    '../mail/src/main/ets/pages/HuaweiAccountManagementPage.ets'), 'utf8')
  assert.match(source, /item\.platformUserId < 0 \?\s*\$r\('app\.string\.huawei_legacy_binding_time'/)
  assert.match(source, /huawei_platform_first_login', DateTimeUtils\.formatUtcDateTime\(item\.createTime/)
  assert.match(source, /huawei_binding_verified_time', DateTimeUtils\.formatUtcDateTime\(item\.verifiedTime/)
  assert.match(source, /huawei_account_time_hint/)
  assert.doesNotMatch(source, /Text\('加入时间：'/)
})

test('Huawei account time labels are localized in every shipped locale', () => {
  for (const locale of ['base', 'en_US']) {
    const values = JSON.parse(fs.readFileSync(path.join(__dirname,
      '../mail/src/main/resources', locale, 'element/string.json'), 'utf8')).string
    for (const name of ['huawei_platform_first_login', 'huawei_legacy_binding_time',
      'huawei_binding_verified_time', 'huawei_account_time_hint']) {
      assert.equal(values.filter(value => value.name === name).length, 1, locale + ':' + name)
    }
  }
})
