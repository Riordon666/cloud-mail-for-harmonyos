import { bundleManager } from '@kit.AbilityKit'
import { deviceInfo } from '@kit.BasicServicesKit'
import { DateTimeUtils } from './DateTimeUtils'

export class DiagnosticEnvironmentSnapshot {
  captured: string = ''
  app: string = ''
  version: string = ''
  system: string = ''
  api: string = ''
  device: string = ''
  appIdentifier: string = ''
  fingerprint: string = ''
  clientId: string = ''
}

export class DiagnosticEnvironment {
  static capture(): DiagnosticEnvironmentSnapshot {
    const snapshot: DiagnosticEnvironmentSnapshot = new DiagnosticEnvironmentSnapshot()
    snapshot.captured = new Date().toISOString()
    try {
      const info: bundleManager.BundleInfo = bundleManager.getBundleInfoForSelfSync(
        bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT)
      snapshot.app = info.name
      snapshot.version = info.versionName + ' (' + info.versionCode.toString() + ')'
    } catch (err) { /* Diagnostics must remain available even if environment lookup fails. */ }
    try {
      const info: bundleManager.BundleInfo = bundleManager.getBundleInfoForSelfSync(
        bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_SIGNATURE_INFO |
        bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_HAP_MODULE |
        bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_METADATA)
      // Application identifiers/fingerprint are public signing metadata, not user/device IDs.
      snapshot.appIdentifier = info.signatureInfo.appIdentifier
      snapshot.fingerprint = info.signatureInfo.fingerprint
      for (const module of info.hapModulesInfo) {
        for (const metadata of module.metadata) {
          if (metadata.name === 'client_id') {
            snapshot.clientId = /^\d{1,32}$/.test(metadata.value) ? metadata.value : '[missing or invalid]'
          }
        }
      }
    } catch (err) { /* A failed metadata read must not prevent inspecting the actual login error. */ }
    try {
      snapshot.system = deviceInfo.osFullName
      snapshot.api = deviceInfo.sdkApiVersion.toString()
      snapshot.device = deviceInfo.deviceType + ' / ' + deviceInfo.productModel
    } catch (err) { /* Do not collect serial numbers, UDID, account IDs or device names. */ }
    return snapshot
  }

  static report(snapshot: DiagnosticEnvironmentSnapshot = DiagnosticEnvironment.capture()): string {
    return 'Cloud Mail diagnostics v1\nCaptured: ' + DateTimeUtils.formatDiagnosticTime(snapshot.captured) +
      '\nApp: ' + (snapshot.app || 'unavailable') + '\nVersion: ' + (snapshot.version || 'unavailable') +
      '\nSystem: ' + (snapshot.system || 'unavailable') + '\nAPI: ' + (snapshot.api || 'unavailable') +
      '\nDevice: ' + (snapshot.device || 'unavailable') +
      '\nApp identifier: ' + (snapshot.appIdentifier || 'unavailable') +
      '\nSigning SHA256: ' + (snapshot.fingerprint || 'unavailable') +
      '\nClient ID: ' + (snapshot.clientId || 'unavailable')
  }
}
