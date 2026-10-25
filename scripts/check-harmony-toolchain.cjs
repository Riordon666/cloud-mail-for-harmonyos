// Read-only preflight: never downloads tools, changes signing, or rewrites the SDK.
const fs = require('node:fs')
const path = require('node:path')

function majorVersion(value) {
  const match = String(value ?? '').match(/^(\d+)(?:\.|$)/)
  return match ? Number(match[1]) : 0
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function checkToolchain(devecoHome, sdkHome = path.join(devecoHome, 'sdk')) {
  const ide = readJson(path.join(devecoHome, 'product-info.json'))
  const sdk = readJson(path.join(sdkHome, 'default', 'sdk-pkg.json'))
  const ets = readJson(path.join(sdkHome, 'default', 'openharmony', 'ets', 'oh-uni-package.json'))
  const problems = []
  if (!ide || majorVersion(ide.version) < 26) {
    problems.push('DevEco Studio 26.0.0 or newer is required; detected: ' + (ide?.version || 'unavailable'))
  }
  if (!sdk?.data || majorVersion(sdk.data.apiVersion) < 26) {
    problems.push('HarmonyOS API 26 SDK is required; detected: ' + (sdk?.data?.apiVersion || 'unavailable'))
  }
  if (!ets || majorVersion(ets.apiVersion) < 26) {
    problems.push('The installed ArkTS SDK is missing or older than API 26.')
  }
  for (const relative of ['tools/node/node.exe', 'tools/hvigor/bin/hvigorw.js', 'jbr/bin/java.exe']) {
    if (!fs.existsSync(path.join(devecoHome, relative))) problems.push('Missing tool: ' + relative)
  }
  return {
    ready: problems.length === 0,
    ideVersion: ide?.version || '',
    sdkVersion: sdk?.data?.version || '',
    sdkApi: sdk?.data?.apiVersion || '',
    problems
  }
}

function main(args) {
  if (args.length < 1 || args.length > 2) {
    console.error('Usage: node scripts/check-harmony-toolchain.cjs "<DevEco Studio directory>" ["<SDK directory>"]')
    return 2
  }
  const result = checkToolchain(path.resolve(args[0]), args[1] ? path.resolve(args[1]) : undefined)
  if (!result.ready) {
    console.error('API 26 build is blocked:')
    for (const problem of result.problems) console.error('- ' + problem)
    console.error('Install the official matching toolchain. Do not lower the target API to hide this error.')
    return 1
  }
  console.log('Toolchain detected: DevEco Studio ' + result.ideVersion + ', SDK ' + result.sdkVersion + ' (API ' + result.sdkApi + ').')
  console.log('Detection passed only; an ArkTS build and device regression tests are still required.')
  return 0
}

module.exports = { majorVersion, checkToolchain, main }
if (require.main === module) process.exitCode = main(process.argv.slice(2))
