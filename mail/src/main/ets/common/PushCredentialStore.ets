import { asset } from '@kit.AssetStoreKit'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'
import { PushRegistration, PushSubscription } from './PushModels'

// Revocation-only credentials are secrets too: never put them in preferences or logs.
export class PushCredentialStore {
  private static readonly ALIAS: string = 'cloudmail.push.registrations'
  private static readonly DISABLED_ALIAS: string = 'cloudmail.push.disabled'
  private static readonly DEVICE_ALIAS: string = 'cloudmail.push.device'
  private static readonly SUBSCRIPTIONS_ALIAS: string = 'cloudmail.push.subscriptions.v2'
  private static readonly CHUNK_BYTES: number = 1024
  private static readonly MAX_RECORD_BYTES: number = 65536

  static readSubscriptions(): PushSubscription[] | null {
    try {
      const value: string = PushCredentialStore.readRecord(PushCredentialStore.SUBSCRIPTIONS_ALIAS)
      // Missing aliases and an explicitly persisted empty list must be distinct
      // so legacy preference consent can never revive after a v2 disable.
      if (value === '[]') { return null }
      const saved: StoredPushConsent[] = (JSON.parse(value) as PushSubscriptionEnvelope).subscriptions
      if (!Array.isArray(saved) || saved.length > 10) { throw new Error('Invalid notification consent') }
      const result: PushSubscription[] = []
      for (let index = 0; index < saved.length; index++) {
        const row: StoredPushConsent = saved[index]
        if (row === null || typeof row.owner !== 'string' || typeof row.profileId !== 'string' ||
          typeof row.instanceId !== 'string' || typeof row.mailboxOwner !== 'string' ||
          typeof row.showPreview !== 'boolean' || typeof row.cloudPollConsent !== 'boolean') {
          throw new Error('Invalid notification consent')
        }
        const item: PushSubscription = new PushSubscription()
        item.owner = row.owner
        item.profileId = row.profileId
        item.instanceId = row.instanceId
        item.mailboxOwner = row.mailboxOwner
        item.showPreview = row.showPreview
        item.cloudPollConsent = row.cloudPollConsent
        result.push(item)
      }
      return result
    } catch (err) {
      if ((err as BusinessError).code === asset.ErrorCode.NOT_FOUND) { return null }
      throw (err as Error)
    }
  }

  static writeSubscriptions(rows: PushSubscription[]): void {
    if (rows.length > 10) { throw new Error('Push mailbox limit reached') }
    const envelope: PushSubscriptionEnvelope = new PushSubscriptionEnvelope()
    for (let index = 0; index < rows.length; index++) {
      const item: PushSubscription = rows[index]
      const row: StoredPushConsent = new StoredPushConsent()
      row.owner = item.owner
      row.profileId = item.profileId
      row.instanceId = item.instanceId
      row.mailboxOwner = item.mailboxOwner
      row.showPreview = item.showPreview
      row.cloudPollConsent = item.cloudPollConsent
      envelope.subscriptions.push(row)
    }
    PushCredentialStore.writeRecord(PushCredentialStore.SUBSCRIPTIONS_ALIAS, JSON.stringify(envelope))
  }

  static read(): PushRegistration[] {
    return JSON.parse(PushCredentialStore.readRecord(PushCredentialStore.ALIAS)) as PushRegistration[]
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
    const secret: Uint8Array = PushCredentialStore.readBytes(alias)
    if (secret.length === 0) { return '[]' }
    return util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(secret)
  }

  private static readBytes(alias: string): Uint8Array {
    const query: asset.AssetMap = new Map()
    query.set(asset.Tag.ALIAS, new util.TextEncoder().encodeInto(alias))
    query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL)
    const rows: asset.AssetMap[] = asset.querySync(query)
    if (rows.length === 0) { return new Uint8Array(0) }
    return rows[0].get(asset.Tag.SECRET) as Uint8Array
  }

  static write(rows: PushRegistration[]): void {
    PushCredentialStore.writeRecord(PushCredentialStore.ALIAS, JSON.stringify(rows))
  }

  private static writeText(name: string, secret: string): void {
    const bytes: Uint8Array = new util.TextEncoder().encodeInto(secret)
    PushCredentialStore.writeBytes(name, bytes)
  }

  private static writeBytes(name: string, bytes: Uint8Array): void {
    if (bytes.length === 0 || bytes.length > PushCredentialStore.CHUNK_BYTES) {
      throw new Error('Push credential asset size exceeded')
    }
    const alias: Uint8Array = new util.TextEncoder().encodeInto(name)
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
      attributes.set(asset.Tag.SYNC_TYPE, asset.SyncType.NEVER)
      asset.addSync(attributes)
    }
    const actual: Uint8Array = PushCredentialStore.readBytes(name)
    if (actual.length !== bytes.length || actual.some((value: number, index: number): boolean => value !== bytes[index])) {
      throw new Error('Push credential persistence failed')
    }
  }

  private static manifest(value: string): PushAssetManifest | null {
    const parsed: PushAssetManifest = JSON.parse(value) as PushAssetManifest
    if (parsed === null || parsed.format === undefined) { return null }
    if (parsed.format !== 'push-chunks-v1' || typeof parsed.generation !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(parsed.generation) || !Number.isSafeInteger(parsed.count) ||
      parsed.count < 1 || parsed.count > 64 || !Number.isSafeInteger(parsed.bytes) ||
      parsed.bytes < 1 || parsed.bytes > PushCredentialStore.MAX_RECORD_BYTES ||
      parsed.count !== Math.ceil(parsed.bytes / PushCredentialStore.CHUNK_BYTES)) {
      throw new Error('Invalid push credential manifest')
    }
    return parsed
  }

  private static chunkAlias(name: string, generation: string, index: number): string {
    return name + '.chunk.' + generation + '.' + index.toString()
  }

  private static readRecord(name: string): string {
    let value: string
    try { value = PushCredentialStore.readText(name) } catch (err) {
      if ((err as BusinessError).code === asset.ErrorCode.NOT_FOUND) { return '[]' }
      throw (err as Error)
    }
    const manifest: PushAssetManifest | null = PushCredentialStore.manifest(value)
    if (manifest === null) { return value } // Upgrade from the original single-asset JSON.
    const bytes: Uint8Array = new Uint8Array(manifest.bytes)
    for (let index = 0; index < manifest.count; index++) {
      let chunk: Uint8Array
      try {
        chunk = PushCredentialStore.readBytes(PushCredentialStore.chunkAlias(name, manifest.generation, index))
      } catch (err) {
        // A missing committed chunk is damaged storage, not absent consent.
        throw new Error('Push credential chunk unavailable')
      }
      const offset: number = index * PushCredentialStore.CHUNK_BYTES
      if (chunk.length !== Math.min(PushCredentialStore.CHUNK_BYTES, manifest.bytes - offset)) {
        throw new Error('Invalid push credential chunk')
      }
      bytes.set(chunk, offset)
    }
    // Decode only after joining: a 1024-byte boundary can split a UTF-8 character.
    return util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(bytes)
  }

  private static writeRecord(name: string, value: string): void {
    const bytes: Uint8Array = new util.TextEncoder().encodeInto(value)
    if (bytes.length < 1 || bytes.length > PushCredentialStore.MAX_RECORD_BYTES) {
      throw new Error('Push credential record size exceeded')
    }
    let previous: PushAssetManifest | null = null
    try { previous = PushCredentialStore.manifest(PushCredentialStore.readText(name)) } catch (err) {
      if ((err as BusinessError).code !== asset.ErrorCode.NOT_FOUND) { throw (err as Error) }
    }
    const next: PushAssetManifest = new PushAssetManifest()
    next.generation = util.generateRandomUUID()
    next.bytes = bytes.length
    next.count = Math.ceil(bytes.length / PushCredentialStore.CHUNK_BYTES)
    let attemptedChunks: number = 0
    let manifestAttempted: boolean = false
    try {
      for (let index = 0; index < next.count; index++) {
        attemptedChunks = index + 1
        const start: number = index * PushCredentialStore.CHUNK_BYTES
        PushCredentialStore.writeBytes(PushCredentialStore.chunkAlias(name, next.generation, index),
          bytes.slice(start, Math.min(start + PushCredentialStore.CHUNK_BYTES, bytes.length)))
      }
      // This small, single-asset update is the commit point. Until it succeeds,
      // the old generation remains readable; no partially written list is visible.
      manifestAttempted = true
      PushCredentialStore.writeText(name, JSON.stringify(next))
    } catch (err) {
      if (!manifestAttempted) { PushCredentialStore.removeChunks(name, next.generation, attemptedChunks) }
      // An update may commit before its acknowledgment/readback fails. Retain
      // both generations in that case; never delete potentially committed data.
      throw (err as Error)
    }
    if (previous !== null) { PushCredentialStore.removeChunks(name, previous.generation, previous.count) }
  }

  private static removeChunks(name: string, generation: string, count: number): void {
    for (let index = 0; index < count; index++) {
      const query: asset.AssetMap = new Map()
      query.set(asset.Tag.ALIAS, new util.TextEncoder().encodeInto(PushCredentialStore.chunkAlias(name, generation, index)))
      try { asset.removeSync(query) } catch (err) {
        // Stale encrypted fragments are harmless; never invalidate a committed
        // snapshot because best-effort garbage collection is temporarily blocked.
      }
    }
  }
}

class PushSubscriptionEnvelope {
  subscriptions: StoredPushConsent[] = []
}

class StoredPushConsent {
  owner: string = ''
  profileId: string = ''
  instanceId: string = ''
  mailboxOwner: string = ''
  showPreview: boolean = true
  cloudPollConsent: boolean = false
}

class PushAssetManifest {
  format: string = 'push-chunks-v1'
  generation: string = ''
  count: number = 0
  bytes: number = 0
}
