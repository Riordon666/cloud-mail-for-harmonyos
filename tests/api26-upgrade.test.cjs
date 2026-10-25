const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { majorVersion, checkToolchain } = require('../scripts/check-harmony-toolchain.cjs')
const root = path.resolve(__dirname, '..')
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8').replace(/^\uFEFF/, '')

test('1.3.0 version metadata is consistent without rewriting old release history', () => {
  const app = JSON.parse(read('AppScope/app.json5')).app
  assert.equal(app.versionName, '1.3.0')
  assert.equal(app.buildVersion, '1.3.0')
  assert.equal(app.versionCode, 1030000)
  const settings = read('mail/src/main/ets/pages/SettingsPage.ets')
  assert.match(settings, /return '1\.3\.0'/)
  assert.match(settings, /return 1030000/)
  assert.match(settings, /new ChangeLogItem\('1\.3\.0', '2026\.10\.25'/)
  assert.match(settings, /new ChangeLogItem\('1\.2\.3', '2026\.10\.04'/)
  const notes = read('release-assets/RELEASE_NOTES-1.3.0.md')
  const readme = read('README.md')
  const appNotes = settings.match(/new ChangeLogItem\('1\.3\.0', '2026\.10\.25', \[([\s\S]*?)\]\)/)[1]
  const readmeNotes = readme.match(/### 1\.3\.0 更新日志\s+([\s\S]*?)(?=### )/)[1]
  const entries = text => [...text.matchAll(/^\d+\. (.+)$/gm)].map(match => match[1].trim())
  assert.equal(entries(notes).length, 8)
  assert.deepEqual([...appNotes.matchAll(/'([^']+)'/g)].map(match => match[1]), entries(notes))
  assert.deepEqual(entries(readmeNotes), entries(notes))
  for (const text of [notes, readmeNotes]) {
    assert.match(text, /2026\.10\.25 · versionCode 1030000/)
    assert.match(text, /加入测试Q群交流群：1075732184/)
  }
  assert.doesNotMatch(notes + readme + appNotes, /开发中|暂不作为正式发布包|再生成正式更新日志/)
})

test('both products target API 26 while retaining the API 23 installation floor', () => {
  // Inspect product fields only; never log signing configuration or snapshot the whole file.
  const config = read('build-profile.json5')
  assert.equal([...config.matchAll(/"targetSdkVersion":\s*"26\.0\.0"/g)].length, 2)
  assert.equal([...config.matchAll(/"compatibleSdkVersion":\s*"6\.1\.0\(23\)"/g)].length, 2)
  assert.equal([...config.matchAll(/"apiCompatibilityCheck":\s*"error"/g)].length, 2)
  for (const file of ['oh-package.json5', 'hvigor/hvigor-config.json5']) {
    assert.match(read(file), /"modelVersion":\s*"26\.0\.0"/)
  }
})

test('immersive material is enabled at entry scope without requesting additional permissions', () => {
  const config = read('mail/src/main/module.json5')
  assert.match(config, /"type":\s*"entry"/)
  assert.equal([...config.matchAll(/"name":\s*"ohos\.arkui\.UIMaterial\.state"/g)].length, 1)
  assert.match(config, /"name":\s*"ohos\.arkui\.UIMaterial\.state",\s*"value":\s*"enable"/)
  const permissionSection = config.slice(config.indexOf('"requestPermissions"'), config.indexOf('"abilities"'))
  assert.deepEqual([...permissionSection.matchAll(/"name":\s*"([^"]+)"/g)].map(match => match[1]), [
    'ohos.permission.INTERNET', 'ohos.permission.DETECT_GESTURE'
  ])
})

test('toolchain versions accept numeric and semantic SDK markers without confusing SDK builds with API level', () => {
  assert.equal(majorVersion(26), 26)
  assert.equal(majorVersion('26.0.0'), 26)
  assert.equal(majorVersion('6.1.1.125'), 6)
  assert.equal(majorVersion(''), 0)
  assert.equal(majorVersion(undefined), 0)
  assert.equal(majorVersion('invalid26'), 0)
})

function withToolchain(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudmail-api26-test-'))
  const write = (relative, value) => {
    const file = path.join(dir, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
  }
  try { callback(dir, write) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('preflight rejects the existing API 24 environment', () => withToolchain((dir, write) => {
  write('product-info.json', { version: '6.1.1.290' })
  write('sdk/default/sdk-pkg.json', { data: { apiVersion: '24', version: '6.1.1.125' } })
  write('sdk/default/openharmony/ets/oh-uni-package.json', { apiVersion: '24' })
  const result = checkToolchain(dir)
  assert.equal(result.ready, false)
  assert.ok(result.problems.some(item => item.includes('detected: 24')))
}))

test('preflight detects a complete matching install but does not claim build verification', () => withToolchain((dir, write) => {
  write('product-info.json', { version: '26.0.0.821' })
  write('sdk/default/sdk-pkg.json', { data: { apiVersion: '26.0.0', version: '26.0.0.999' } })
  write('sdk/default/openharmony/ets/oh-uni-package.json', { apiVersion: '26.0.0' })
  for (const file of ['tools/node/node.exe', 'tools/hvigor/bin/hvigorw.js', 'jbr/bin/java.exe']) write(file, '')
  const result = checkToolchain(dir)
  assert.equal(result.ready, true)
  assert.deepEqual(result.problems, [])
  write('sdk/default/openharmony/ets/oh-uni-package.json', { apiVersion: '24' })
  assert.equal(checkToolchain(dir).ready, false)
}))

test('preflight fails closed for missing and malformed metadata', () => withToolchain((dir, write) => {
  assert.equal(checkToolchain(dir).ready, false)
  write('product-info.json', '{not json')
  assert.equal(checkToolchain(dir).ready, false)
}))

function uiModifiers(api26) {
  const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')
  const compiled = ts.transpileModule(read('mail/src/main/ets/common/Api26UiModifiers.ets'), {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS }
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', '$r', 'GestureShortcut', 'WordBreak', 'ScrollDirectionalLockType', compiled)(
    () => ({ deviceInfo: { apiAvailable: () => api26 } }), mod, mod.exports, key => key,
    api26 ? { PRIMARY: 0 } : undefined, api26 ? { NORMAL: 0 } : undefined, api26 ? { ALL: 0 } : undefined)
  return mod.exports
}

test('API 26 UI enhancements do not call unavailable APIs on older systems', () => {
  const ui = uiModifiers(false)
  new ui.MailScrollGestureModifier().applyNormalAttribute({})
  new ui.MailAccessibilityModifier(true, false, () => {}, () => {}).applyNormalAttribute({})
  new ui.NextSectionFocusModifier('section').applyNormalAttribute({})
  new ui.MailSubjectTypographyModifier().applyNormalAttribute({})
  new ui.MailBodyInputModifier().applyNormalAttribute({})
  new ui.MailWebScrollModifier().applyNormalAttribute({})
})

test('smart gesture targets scrolling without selectable clicks or destructive actions', () => {
  const ui = uiModifiers(true)
  let received
  new ui.MailScrollGestureModifier().applyNormalAttribute({ smartGestureShortcut: value => { received = value } })
  assert.deepEqual(received, { enabled: true, selectable: false, action: 0 })
  for (const page of ['InboxPage', 'SentPage', 'StarredPage', 'DraftsPage', 'DetailPage']) {
    assert.match(read('mail/src/main/ets/pages/' + page + '.ets'), /attributeModifier\(new MailScrollGestureModifier\(\)\)/)
  }
  assert.doesNotMatch(read('mail/src/main/ets/pages/ComposePage.ets'), /MailScrollGestureModifier|smartGestureShortcut/)
})

test('accessible mail actions use existing callbacks and reflect unread/star state', () => {
  const ui = uiModifiers(true)
  let actions
  const calls = []
  const target = { accessibilityCustomActions: value => { actions = value } }
  new ui.MailAccessibilityModifier(true, false, () => calls.push('read'), () => calls.push('star')).applyNormalAttribute(target)
  assert.deepEqual(actions.map(action => action.name), ['app.string.mail_accessibility_mark_read', 'app.string.mail_accessibility_star'])
  actions.forEach(action => action.onAction())
  assert.deepEqual(calls, ['read', 'star'])
  new ui.MailAccessibilityModifier(false, true, () => {}, () => {}).applyNormalAttribute(target)
  assert.deepEqual(actions.map(action => action.name), ['app.string.mail_accessibility_unstar'])
  new ui.MailAccessibilityModifier(false, false).applyNormalAttribute(target)
  assert.deepEqual(actions, [])
  let focus
  new ui.NextSectionFocusModifier('records').applyNormalAttribute({ accessibilityNextFocusId: (...args) => { focus = args } })
  assert.deepEqual(focus, ['records', { isConsiderDescendants: true }])
})

test('all HDS blur offsets use dimension resources without dropping the gradient effect', () => {
  const dimensions = JSON.parse(read('mail/src/main/resources/base/element/float.json')).float
  assert.equal(dimensions.find(item => item.name === 'title_blur_start').value, '0vp')
  assert.equal(dimensions.find(item => item.name === 'title_blur_end').value, '20vp')
  let count = 0
  for (const area of ['pages', 'components']) {
    const directory = 'mail/src/main/ets/' + area
    for (const name of fs.readdirSync(path.join(root, directory)).filter(name => name.endsWith('.ets'))) {
      const source = read(directory + '/' + name)
      if (!source.includes('blurEffectiveStartOffset')) continue
      assert.doesNotMatch(source, /blurEffective(?:Start|End)Offset: LengthMetrics\.vp\(/)
      assert.match(source, /blurEffectiveStartOffset: LengthMetrics.resource\(\$r\('app.float.title_blur_start'\)\)/)
      assert.match(source, /ScrollEffectType.GRADIENT_BLUR/)
      count++
    }
  }
  assert.ok(count >= 15)
  assert.match(read('mail/src/main/ets/pages/Index.ets'), /HdsTabs\(\{[^\n]+barPosition: BarPosition.End/)
})

test('parallel view uses the mail-only navigation host and keeps non-reader routes full screen', () => {
  const config = JSON.parse(read('mail/src/main/resources/base/profile/easy_go.json'))
  const display = config.common.displayModeOptions
  const split = display.navigationSplitOptions
  assert.equal(display.wideWindowMode, 'navigationSplit')
  assert.equal(display.squareWindowMode, 'navigationSplit')
  assert.equal(display.routerSplitOptions, undefined)
  assert.equal(split.homePage, 'navBar')
  assert.equal(split.homeNavigationId, 'cloudmail-main-navigation')
  assert.equal(split.mode, 1)
  assert.equal(split.wideSplit.ratio, '1 | 2')
  assert.equal(split.squareSplit.ratio, '1 | 1')
  assert.equal(split.enableReducedContainerSize, true)
  assert.equal(split.drawableRectHook, true)
  assert.equal(split.disablePlaceholder, true)
  assert.equal(split.fullScreenPages.includes('DetailPage'), false)
  assert.equal(new Set(split.fullScreenPages).size, split.fullScreenPages.length)
  const index = read('mail/src/main/ets/pages/Index.ets')
  assert.match(index, /\.id\('cloudmail-main-navigation'\)/)
  assert.match(index, /\.id\('cloudmail-auth-navigation'\)[\s\S]+?\.mode\(NavigationMode.Stack\)/)
  assert.equal(index.match(/HdsNavigation\(this.pathStack\)/g).length, 2)
  const routes = [...index.matchAll(/name === ['"]([^'"]+)['"]/g)].map(match => match[1])
  for (const route of routes.filter(name => name !== 'DetailPage')) {
    assert.ok(split.fullScreenPages.includes(route), route + ' must not split')
  }
  assert.equal(read('mail/src/main/module.json5').match(/"easyGo": "\$profile:easy_go"/g).length, 1)
})

test('parallel view ratios and option names match the installed API 26 SDK schema', () => {
  const schemaPath = path.join(process.env.DEVECO_SDK_HOME || 'D:/DevEco Studio/sdk',
    'default/hms/toolchains/modulecheck/easy_go.json')
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'))
  const split = JSON.parse(read('mail/src/main/resources/base/profile/easy_go.json'))
    .common.displayModeOptions.navigationSplitOptions
  const properties = schema.definitions.navigationSplitOptions.properties
  for (const key of Object.keys(split)) assert.ok(properties[key], 'Unknown SDK option: ' + key)
  for (const key of ['wideSplit', 'squareSplit']) {
    assert.match(split[key].ratio, new RegExp(properties[key].properties.ratio.pattern))
  }
})

function compileLogic(source) {
  const ts = require(process.env.TYPESCRIPT_PATH || 'D:/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript')
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS }
  }).outputText
}

test('repeated mail selection replaces only the current reader and preserves drafts beneath it', () => {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', compileLogic(read('mail/src/main/ets/common/MailNavigation.ets')))(
    () => ({}), mod, mod.exports)
  const stack = {
    paths: [],
    getAllPathName() { return this.paths.map(item => item.name) },
    pushPathByName(name, param) { this.paths.push({ name, param }) },
    replacePathByName(name, param) { this.paths[this.paths.length - 1] = { name, param } }
  }
  for (let id = 1; id <= 50; id++) mod.exports.MailNavigation.openDetail(stack, { id })
  assert.deepEqual(stack.paths, [{ name: 'DetailPage', param: { id: 50 } }])
  stack.paths = [{ name: 'ComposePage', param: { draftId: 7 } }]
  mod.exports.MailNavigation.openDetail(stack, { id: 51 })
  assert.equal(stack.paths[0].param.draftId, 7)
  assert.equal(stack.paths.length, 2)
  for (const page of ['InboxPage', 'SentPage', 'StarredPage', 'Index']) {
    assert.match(read('mail/src/main/ets/pages/' + page + '.ets'), /MailNavigation.openDetail\(this.pathStack,/)
  }
})

test('tab switches and logout clear stale detail state without clearing on token refresh', () => {
  const source = read('mail/src/main/ets/pages/Index.ets')
  const methods = source.slice(source.indexOf('  private onAuthChanged()'), source.indexOf('  private onInstanceChanged()'))
  const Home = new Function(compileLogic('class Home {' + methods + '}\nreturn Home'))()
  const home = new Home()
  let clears = 0
  Object.assign(home, { authToken: 'refreshed', pathStack: { clear: () => clears++ },
    currentTab: 0, pushOpenSequence: 8, isHomePrepared: true, showAccountCenterSheet: true, inboxSearchText: 'query' })
  home.onAuthChanged()
  assert.equal(clears, 0)
  home.changeTab(0)
  assert.equal(clears, 0)
  home.changeTab(3)
  assert.equal(clears, 1)
  assert.equal(home.pushOpenSequence, 9)
  home.authToken = ''
  home.onAuthChanged()
  assert.equal(clears, 2)
  assert.equal(home.currentTab, 0)
  assert.equal(home.pushOpenSequence, 10)
  assert.equal(home.isHomePrepared, false)
  assert.equal(home.showAccountCenterSheet, false)
  assert.equal(home.inboxSearchText, '')
  assert.match(source, /@StorageLink\('authToken'\) @Watch\('onAuthChanged'\)/)
})

test('composer focus distinguishes editable leaves from attachment sections and keeps text values readable', () => {
  let focus
  const ui = uiModifiers(true)
  new ui.NextSectionFocusModifier('compose-body', false).applyNormalAttribute({
    accessibilityNextFocusId: (...args) => { focus = args }
  })
  assert.deepEqual(focus, ['compose-body', { isConsiderDescendants: false }])
  new (uiModifiers(false).NextSectionFocusModifier)('compose-body', false).applyNormalAttribute({})
  const source = read('mail/src/main/ets/pages/ComposePage.ets')
  assert.match(source, /NextSectionFocusModifier\('compose-body', false\)/)
  assert.match(source, /attributeModifier\(new MailBodyInputModifier\(\)\)/)
  assert.match(read('mail/src/main/ets/common/Api26UiModifiers.ets'), /NextSectionFocusModifier\('compose-attachments'\)/)
  for (const id of ['compose-recipient', 'compose-subject', 'compose-body', 'compose-attachments']) {
    assert.equal(source.split(".id('" + id + "')").length - 1, 1)
  }
  for (const label of ['recipient', 'subject', 'body']) {
    assert.match(source, new RegExp("accessibilityDescription\\(\\$r\\('app.string.compose_" + label + "_label'\\)\\)"))
  }
  const starred = read('mail/src/main/ets/pages/StarredPage.ets')
  assert.match(starred, /starred: true/)
  assert.match(starred, /onToggleStar: \(\) => \{ this.cancelStar\(item.id\) \}/)
  for (const locale of ['base', 'en_US']) {
    const strings = JSON.parse(read('mail/src/main/resources/' + locale + '/element/string.json')).string
    for (const key of ['compose_recipient_label', 'compose_subject_label', 'compose_body_label', 'compose_remove_attachment']) {
      assert.equal(strings.filter(item => item.name === key).length, 1)
    }
  }
})

test('API 26 text modifiers only change layout and preserve the composer focus target', () => {
  const ui = uiModifiers(true)
  const calls = []
  const target = {
    wordBreak(value) { calls.push(['wrap', value]); return this },
    orphanCharOptimization(value) { calls.push(['orphans', value]); return this },
    accessibilityNextFocusId(...args) { calls.push(['focus', ...args]); return this }
  }
  new ui.MailSubjectTypographyModifier().applyNormalAttribute(target)
  assert.deepEqual(calls, [['wrap', 0], ['orphans', true]])
  calls.length = 0
  new ui.MailBodyInputModifier().applyNormalAttribute(target)
  assert.deepEqual(calls, [
    ['focus', 'compose-attachments', { isConsiderDescendants: true }], ['wrap', 0], ['orphans', true]
  ])
})

test('HTML mail locks the initial scrolling axis without enabling scripts or removing horizontal scrolling', () => {
  const calls = []
  new (uiModifiers(true).MailWebScrollModifier)().applyNormalAttribute({
    enableScrollDirectionalLock: (...args) => calls.push(args)
  })
  assert.deepEqual(calls, [[true, 0]])
  const source = read('mail/src/main/ets/pages/DetailPage.ets')
  assert.match(source, /attributeModifier\(new MailWebScrollModifier\(\)\)/)
  assert.match(source, /\.javaScriptAccess\(false\)/)
  assert.match(source, /\.layoutMode\(WebLayoutMode.FIT_CONTENT\)/)
  assert.doesNotMatch(source, /\.javaScriptAccess\(true\)|overflow-x:\s*hidden/)
})

function panePolicy() {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', compileLogic(read('mail/src/main/ets/common/MailPaneLayout.ets')))(
    () => ({ default: { BREAKPOINT_MD: 600 } }), mod, mod.exports)
  return mod.exports.MailPaneLayout
}

test('attachment layout uses the actual pane, returning to one column below the breakpoint', () => {
  const layout = panePolicy()
  for (const width of [0, 200, 320, 599.9, -1, NaN, Infinity]) assert.equal(layout.attachmentWidth(width), '100%')
  for (const width of [600, 720, 840, 1920]) assert.equal(layout.attachmentWidth(width), '48%')
  assert.deepEqual([840, 400, 600, 320].map(width => layout.attachmentWidth(width)), ['48%', '100%', '48%', '100%'])
})

test('editor size is bounded for keyboard, landscape, initial layout and very large windows', () => {
  const layout = panePolicy()
  assert.equal(layout.editorHeight(0), 300)
  assert.equal(layout.editorHeight(NaN), 300)
  assert.equal(layout.editorHeight(Infinity), 300)
  assert.equal(layout.editorHeight(-1), 300)
  assert.equal(layout.editorHeight(300), 240)
  assert.equal(layout.editorHeight(800), 360)
  assert.equal(layout.editorHeight(1800), 480)
})

test('container resizing reuses a single editor/reader subtree and never resets draft or web content', () => {
  for (const [page, body, end] of [
    ['ComposePage', 'composeBody', '  private async requestSend()'],
    ['DetailPage', 'readerBody', '  private prevEmail()']
  ]) {
    const source = read('mail/src/main/ets/pages/' + page + '.ets')
    const build = source.slice(source.indexOf('  build() {'), source.indexOf('  @Builder', source.indexOf('  build() {')))
    assert.match(build, /if \(deviceInfo.apiAvailable\('26\.0\.0'\)\) \{\s+ContainerReader\(\{ size: this.paneSize!! \}\)/)
    assert.match(build, new RegExp('} else \\{\\s+this\\.' + body + '\\(\\)'))
    assert.match(build, /\.width\('100%'\)\.height\('100%'\)/)
    const content = source.slice(source.indexOf('  private ' + body + '()'), source.indexOf(end))
    assert.doesNotMatch(content, /if \(this\.paneSize|loadMailContent\(\).*paneSize/)
    // Resizing only binds size; the original editor onChange remains responsible for user edits.
    assert.doesNotMatch(build, /this\.(content|attachments|email)\s*=/)
    assert.match(source, /@State paneSize: Size = \{ width: 0, height: 0 \}/)
    assert.match(content, /MailPaneLayout.attachmentWidth\(this.paneSize.width\)/)
    assert.match(content, /constraintSize\(\{ maxWidth: Constants.CONTENT_MAX_WIDTH \}\)/)
    assert.match(content, /\.align\(Alignment.TopStart\)/)
  }
  const composer = read('mail/src/main/ets/pages/ComposePage.ets')
  assert.equal(composer.match(/TextArea\(\{/g).length, 1)
  assert.match(composer, /MailPaneLayout.editorHeight\(this.paneSize.height\)/)
  const reader = read('mail/src/main/ets/pages/DetailPage.ets')
  assert.equal(reader.match(/Web\(\{/g).length, 1)
})

test('new attachment labels exist in both supported locales without duplicate keys', () => {
  for (const locale of ['base', 'en_US']) {
    const strings = JSON.parse(read('mail/src/main/resources/' + locale + '/element/string.json')).string
    for (const name of ['compose_add_attachment', 'compose_attachment_limit', 'compose_attachment_count',
      'mail_attachment_download', 'mail_attachment_download_named']) {
      assert.equal(strings.filter(item => item.name === name).length, 1)
    }
  }
})
