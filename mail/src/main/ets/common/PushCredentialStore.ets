import { asset } from '@kit.AssetStoreKit'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'
import { PushRegistration } from './PushModels'

// Revocation-only credentials are secrets too: never put them in preferences or logs.
export class PushCredentialStore {
  private static readonly ALIAS: string = 'cloudmail.push.registrations'
  private static readonly DISABLED_ALIAS: string = 'cloudmail.push.disabled'
  private static readonly DEVICE_ALIAS: string = 'cloudmail.push.device'

  static read(): PushRegistration[] {
    return JSON.parse(PushCredentialStore.readText(PushCredentialStore.ALIAS)) as PushRegistration[]
  }

  static isDisabled(): boolean {
    try { return PushCredentialStore.readText(PushCredentialStore.DISABLED_ALIAS) === 'true' } catch (err) {
      if ((err as BusinessError).code === asset.ErrorCode.NOT_FOUND) { return false }
      throw (err as Error)
    }
  }

  static setDisabled(disabled: boolean): void {
    PushCredentialStore.writeText(PushCredentialStore.DISABLED_ALIAS, disabled ? 'true' : 'false')
  }

  static readDeviceId(): string {
    try {
      const deviceId: string = PushCredentialStore.readText(PushCredentialStore.DEVICE_ALIAS)
      return deviceId === '[]' ? '' : deviceId
    } catch (err) {
      if ((err as BusinessError).code === asset.ErrorCode.NOT_FOUND) { return '' }
      throw (err as Error)
    }
  }

  static writeDeviceId(deviceId: string): void {
    if (deviceId === '') { throw new Error('Push device identity must not be empty') }
    PushCredentialStore.writeText(PushCredentialStore.DEVICE_ALIAS, deviceId)
  }

  private static readText(alias: string): string {
    const query: asset.AssetMap = new Map()
    query.set(asset.Tag.ALIAS, new util.TextEncoder().encodeInto(alias))
    query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL)
    const rows: asset.AssetMap[] = asset.querySync(query)
    if (rows.length === 0) { return '[]' }
    const secret: Uint8Array = rows[0].get(asset.Tag.SECRET) as Uint8Array
    return util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(secret)
  }

  static write(rows: PushRegistration[]): void {
    PushCredentialStore.writeText(PushCredentialStore.ALIAS, JSON.stringify(rows))
  }

  private static writeText(name: string, secret: string): void {
    const alias: Uint8Array = new util.TextEncoder().encodeInto(name)
    const bytes: Uint8Array = new util.TextEncoder().encodeInto(secret)
    const query: asset.AssetMap = new Map()
    query.set(asset.Tag.ALIAS, alias)
    const update: asset.AssetMap = new Map()
    update.set(asset.Tag.SECRET, bytes)
    try {
      asset.updateSync(query, update)
    } catch (err) {
      if ((err as BusinessError).code !== asset.ErrorCode.NOT_FOUND) { throw (err as Error) }
      const attributes: asset.AssetMap = new Map()
      attributes.set(asset.Tag.ALIAS, alias)
      attributes.set(asset.Tag.SECRET, bytes)
      attributes.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED)
      asset.addSync(attributes)
    }
    if (PushCredentialStore.readText(name) !== secret) {
      throw new Error('Push credential persistence failed')
    }
  }
}
