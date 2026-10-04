import { common, UIAbility, Want } from '@kit.AbilityKit'
import { preferences } from '@kit.ArkData'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'
import { notificationManager } from '@kit.NotificationKit'
import { pushCommon, pushService } from '@kit.PushKit'
import Constants from './Constants'
import { ExternalHttpClient } from './ExternalHttpClient'
import { ApiException, ApiResponse } from './HttpClient'
import { PlatformSessionService } from './PlatformSessionService'
import { SessionService } from './SessionService'
import { InstanceRegistry } from './InstanceRegistry'
import { PushCredentialStore } from './PushCredentialStore'
import { PushDeviceRequest, PushOpenTarget, PushRegistration, PushRevokeRequest } from './PushModels'
import { DiagnosticStage, DiagnosticStore } from './DiagnosticStore'

export class PushService {
  private static settings: preferences.Preferences | null = null
  private static owner: string = ''
  private static profileId: string = ''
  private static deviceId: string = ''
  private static enabled: boolean = false
  private static showPreview: boolean = true
  private static instanceId: string = ''
  private static mailboxOwner: string = ''
  private static cloudPollConsent: boolean = false
  private static generation: number = 0
  private static token: string = ''
  private static tokenRevision: number = 0
  private static lastSync: number = 0
  private static registrations: PushRegistration[] = []
  private static pendingUnbind: string[] = []
  private static queue: Promise<void> = Promise.resolve()
  private static pendingOpen: PushOpenTarget | null = null
  private static ready: boolean = false
  private static listener: (token: string) => void = (token: string): void => {
    PushService.tokenRevision++
    PushService.token = token
    PushService.lastSync = 0
    PushService.refresh()
  }

  static initialize(context: common.UIAbilityContext, ability: UIAbility): void {
    PushService.ready = false
    AppStorage.setOrCreate('pushEnabled', false)
    AppStorage.setOrCreate('pushStatus', 'off')
    AppStorage.setOrCreate('pushOpenRevision', 0)
    AppStorage.setOrCreate('pushShowPreview', true)
    AppStorage.setOrCreate('pushIsPolling', false)
    try {
      PushService.settings = preferences.getPreferencesSync(context, { name: 'cloud_mail_push' })
      PushService.deviceId = PushService.settings.getSync('deviceId', '') as string
      if (PushService.deviceId === '') { PushService.deviceId = util.generateRandomUUID() }
      PushService.owner = PushService.settings.getSync('owner', '') as string
      PushService.profileId = PushService.settings.getSync('profileId', '') as string
      PushService.enabled = PushService.settings.getSync('enabled', false) as boolean
      PushService.showPreview = PushService.settings.getSync('showPreview', true) as boolean
      PushService.instanceId = PushService.settings.getSync('instanceId', '') as string
      PushService.mailboxOwner = PushService.settings.getSync('mailboxOwner', '') as string
      PushService.cloudPollConsent = PushService.settings.getSync('cloudPollConsent', false) as boolean
      PushService.pendingUnbind = JSON.parse(PushService.settings.getSync('pendingUnbind', '[]') as string) as string[]
      if (PushCredentialStore.isDisabled()) {
        PushService.enabled = false
        if (PushService.profileId !== '' && !PushService.pendingUnbind.includes(PushService.profileId)) {
          PushService.pendingUnbind.push(PushService.profileId)
        }
        PushService.profileId = ''
        PushService.owner = ''
      }
      try {
        PushService.registrations = PushCredentialStore.read()
      } catch (err) {
        if ((err as BusinessError).code !== 24000002) { throw (err as Error) }
      }
      if (PushService.enabled && PushService.registrations.length === 0) {
        // Registration may have succeeded before its response/secret was saved. Retire the
        // bound profile durably before forgetting it, including after a restored backup.
        if (PushService.profileId !== '' && !PushService.pendingUnbind.includes(PushService.profileId)) {
          PushService.pendingUnbind.push(PushService.profileId)
        }
        PushService.settings.putSync('pendingUnbind', JSON.stringify(PushService.pendingUnbind))
        PushService.settings.flushSync()
        PushService.owner = ''
        PushService.profileId = ''
        PushService.enabled = false
      }
      // A backup can contain enabled=false too. Only a matching local secure marker
      // proves the preference deviceId belongs to this device, regardless of consent.
      if (PushService.registrations.length === 0 &&
        PushCredentialStore.readDeviceId() !== PushService.deviceId) {
        PushService.deviceId = util.generateRandomUUID()
      }
      if (!PushService.enabled) {
        PushService.showPreview = true
        PushService.instanceId = ''
        PushService.mailboxOwner = ''
        PushService.cloudPollConsent = false
      }
      PushService.persist()
      PushService.ready = true
      AppStorage.set('pushEnabled', PushService.enabled)
      AppStorage.set('pushShowPreview', PushService.showPreview)
      AppStorage.set('pushIsPolling', PushService.enabled &&
        PushService.instanceId !== InstanceRegistry.getDefaultInstanceId())
      if (!PushService.enabled && PushService.pendingUnbind.length > 0) {
        AppStorage.set('pushStatus', 'pending_off')
      }
      pushService.on('tokenUpdate', ability, PushService.listener)
    } catch (err) {
      AppStorage.set('pushStatus', 'error')
      console.error('Push initialization failed')
      DiagnosticStore.error(DiagnosticStage.PUSH, err)
    }
    PushService.refresh()
  }

  static destroy(): void {
    try { pushService.off('tokenUpdate', PushService.listener) } catch (err) {
      console.error('Push listener removal failed')
    }
  }

  static async enable(context: common.UIAbilityContext, cloudPollConsent: boolean = false,
    consentInstanceId: string = '', consentOwnerEmail: string = ''): Promise<void> {
    if (!PushService.ready || PlatformSessionService.getToken() === '' ||
      PlatformSessionService.getHuaweiUserId() === '') { throw new Error('Push platform login required') }
    const owner: string = PlatformSessionService.getHuaweiUserId()
    const instanceId: string = SessionService.getActiveInstanceId()
    const mailboxOwner: string = PushService.currentMailboxOwner()
    if (mailboxOwner === '' || SessionService.getToken() === '') { throw new Error('Mailbox login required') }
    const polling: boolean = instanceId !== InstanceRegistry.getDefaultInstanceId()
    if (polling && (!cloudPollConsent || consentInstanceId !== instanceId ||
      consentOwnerEmail.trim().toLowerCase() !== mailboxOwner)) { throw new Error('Cloud polling consent required') }
    const generation: number = PushService.generation
    await notificationManager.requestEnableNotification(context)
    if (!await notificationManager.isNotificationEnabled()) { throw new Error('Push permission denied') }
    if (owner !== PlatformSessionService.getHuaweiUserId() || generation !== PushService.generation ||
      instanceId !== SessionService.getActiveInstanceId() || mailboxOwner !== PushService.currentMailboxOwner()) {
      throw new Error('Push login changed')
    }
    if (PushService.owner !== owner || PushService.profileId === '' ||
      PushService.instanceId !== instanceId || PushService.mailboxOwner !== mailboxOwner) {
      PushService.owner = owner
      PushService.profileId = util.generateRandomUUID()
      PushService.showPreview = true
    }
    PushService.instanceId = instanceId
    PushService.mailboxOwner = mailboxOwner
    PushService.cloudPollConsent = polling && cloudPollConsent
    PushService.enabled = true
    PushService.lastSync = 0
    try {
      PushCredentialStore.writeDeviceId(PushService.deviceId)
      PushService.persist()
      PushCredentialStore.setDisabled(false)
    } catch (err) {
      PushService.disable()
      throw (err as Error)
    }
    AppStorage.set('pushEnabled', true)
    AppStorage.set('pushShowPreview', PushService.showPreview)
    AppStorage.set('pushIsPolling', polling)
    try {
      await PushService.enqueue((): Promise<void> => PushService.synchronize())
    } catch (err) {
      AppStorage.set('pushStatus', 'error')
      throw (err as Error)
    }
  }

  static async setShowPreview(showPreview: boolean): Promise<void> {
    if (!PushService.ready || !PushService.enabled || !PushService.scopeMatchesCurrent() ||
      PlatformSessionService.getToken() === '') { throw new Error('Push session required') }
    if (showPreview === PushService.showPreview) { return }
    const owner: string = PushService.owner
    const profile: string = PushService.profileId
    const generation: number = PushService.generation
    try {
      await PushService.enqueue(async (): Promise<void> => {
        if (!PushService.isCurrent(owner, profile, generation)) { throw new Error('Push login changed') }
        await PushService.synchronize(showPreview)
        if (!PushService.isCurrent(owner, profile, generation) || PushService.showPreview !== showPreview) {
          throw new Error('Push preview not synchronized')
        }
      })
    } catch (err) {
      if (PushService.enabled && generation === PushService.generation &&
        owner === PushService.owner && PushService.scopeMatchesCurrent()) {
        // Enabling content may have reached the server even when its response is lost.
        // Stop this profile instead of continuing to imply that notifications stay private.
        if (showPreview) { PushService.disable() } else { AppStorage.set('pushStatus', 'error') }
      }
      throw (err as Error)
    }
  }

  static disable(): void {
    PushService.generation++
    PushService.enabled = false
    // Independent durable tombstone: a preferences write failure must not re-enable push on restart.
    try { PushCredentialStore.setDisabled(true) } catch (err) { console.error('Push off guard save failed') }
    PushService.lastSync = 0
    PushService.pendingOpen = null
    if (PushService.profileId !== '' && !PushService.pendingUnbind.includes(PushService.profileId)) {
      PushService.pendingUnbind.push(PushService.profileId)
    }
    PushService.profileId = ''
    PushService.owner = ''
    PushService.instanceId = ''
    PushService.mailboxOwner = ''
    PushService.cloudPollConsent = false
    PushService.showPreview = true
    try { PushService.persist() } catch (err) { console.error('Push preference save failed') }
    AppStorage.set('pushEnabled', false)
    AppStorage.set('pushShowPreview', true)
    AppStorage.set('pushIsPolling', false)
    AppStorage.set('pushStatus', 'off')
    // Local unbinding starts immediately even when an upload is in flight or the server is offline.
    PushService.flushUnbinds().catch(() => { AppStorage.set('pushStatus', 'pending_off') })
    PushService.refresh()
  }

  static refresh(): void {
    if (!PushService.ready) { return }
    if (PushService.enabled && !PushService.scopeMatchesCurrent()) { PushService.disable(); return }
    PushService.enqueue((): Promise<void> => PushService.synchronize()).catch((err: Error) => {
      AppStorage.set('pushStatus', PushService.enabled ? 'error' : 'pending_off')
      console.error('Push synchronization failed')
      if (!(err instanceof ApiException)) { DiagnosticStore.error(DiagnosticStage.PUSH, err) }
    })
  }

  static currentProfileId(): string {
    return PushService.enabled && PushService.scopeMatchesCurrent()
      ? PushService.profileId : ''
  }

  static receiveWant(want: Want): void {
    const parameters = want.parameters
    if (parameters === undefined || parameters['pushKind'] !== 'new_mail') { return }
    if (typeof parameters['pushInstanceId'] !== 'string' || typeof parameters['pushOwnerEmail'] !== 'string' ||
      typeof parameters['pushProfileId'] !== 'string') { return }
    if ((typeof parameters['pushAccountId'] !== 'string' && typeof parameters['pushAccountId'] !== 'number') ||
      (typeof parameters['pushEmailId'] !== 'string' && typeof parameters['pushEmailId'] !== 'number')) { return }
    const target: PushOpenTarget = new PushOpenTarget()
    const mode = parameters['pushOpenMode']
    if (mode !== undefined && mode !== 'detail' && mode !== 'inbox') { return }
    target.openMode = mode === 'inbox' ? 'inbox' : 'detail'
    target.instanceId = parameters['pushInstanceId'] as string
    target.ownerEmail = parameters['pushOwnerEmail'] as string
    target.profileId = parameters['pushProfileId'] as string
    target.accountId = Number(parameters['pushAccountId'])
    target.emailId = Number(parameters['pushEmailId'])
    if (!Number.isSafeInteger(target.accountId) || target.accountId < 0 ||
      (target.openMode === 'detail' && target.accountId === 0) ||
      !Number.isSafeInteger(target.emailId) || target.emailId <= 0 ||
      target.instanceId.length > 160 || target.ownerEmail.length > 320 || target.profileId.length > 128) { return }
    PushService.pendingOpen = target
    const revision: number = (AppStorage.get('pushOpenRevision') as number | undefined) ?? 0
    AppStorage.setOrCreate('pushOpenRevision', revision + 1)
  }

  static takeOpenTarget(): PushOpenTarget | null {
    const target: PushOpenTarget | null = PushService.pendingOpen
    PushService.pendingOpen = null
    return target
  }

  private static enqueue(task: () => Promise<void>): Promise<void> {
    const pending: Promise<void> = PushService.queue.then(task, task)
    PushService.queue = pending.catch(() => {})
    return pending
  }

  private static persist(): void {
    if (PushService.settings === null) { return }
    PushService.settings.putSync('deviceId', PushService.deviceId)
    PushService.settings.putSync('owner', PushService.owner)
    PushService.settings.putSync('profileId', PushService.profileId)
    PushService.settings.putSync('enabled', PushService.enabled)
    PushService.settings.putSync('showPreview', PushService.showPreview)
    PushService.settings.putSync('instanceId', PushService.instanceId)
    PushService.settings.putSync('mailboxOwner', PushService.mailboxOwner)
    PushService.settings.putSync('cloudPollConsent', PushService.cloudPollConsent)
    PushService.settings.putSync('pendingUnbind', JSON.stringify(PushService.pendingUnbind))
    PushService.settings.flushSync()
  }

  private static async flushUnbinds(): Promise<void> {
    const pending: string[] = PushService.pendingUnbind.slice()
    for (let index = 0; index < pending.length; index++) {
      await pushService.unbindAppProfileId(pending[index])
      PushService.pendingUnbind = PushService.pendingUnbind.filter((value: string): boolean => value !== pending[index])
      PushService.persist()
    }
  }

  private static async revoke(registration: PushRegistration): Promise<void> {
    const body: PushRevokeRequest = new PushRevokeRequest()
    body.deviceId = registration.deviceId
    body.appProfileId = registration.appProfileId
    body.unregisterToken = registration.unregisterToken
    await ExternalHttpClient.post(Constants.CONTROL_API_URL, '/v1/push/devices/revoke', JSON.stringify(body))
    PushService.registrations = PushService.registrations.filter((item: PushRegistration): boolean =>
      item.appProfileId !== registration.appProfileId)
    PushCredentialStore.write(PushService.registrations)
  }

  private static isCurrent(owner: string, profile: string, generation: number): boolean {
    return PushService.enabled && generation === PushService.generation && owner === PushService.owner &&
      profile === PushService.profileId && PushService.scopeMatchesCurrent()
  }

  private static currentMailboxOwner(): string {
    return ((AppStorage.get('authEmail') as string | undefined) ?? '').trim().toLowerCase()
  }

  private static scopeMatchesCurrent(): boolean {
    return PushService.owner === PlatformSessionService.getHuaweiUserId() &&
      SessionService.getToken() !== '' &&
      PushService.instanceId === SessionService.getActiveInstanceId() &&
      PushService.mailboxOwner !== '' && PushService.mailboxOwner === PushService.currentMailboxOwner()
  }

  private static async synchronize(preview: boolean | undefined = undefined): Promise<void> {
    if (!PushService.ready) { return }
    if (PushService.enabled && !PushService.scopeMatchesCurrent()) {
      PushService.disable()
    }
    await PushService.flushUnbinds()
    const stale: PushRegistration[] = PushService.registrations.filter((item: PushRegistration): boolean =>
      !PushService.enabled || item.appProfileId !== PushService.profileId)
    for (let index = 0; index < stale.length; index++) { await PushService.revoke(stale[index]) }
    if (!PushService.enabled) { AppStorage.set('pushStatus', 'off'); return }
    if (!await notificationManager.isNotificationEnabled()) {
      PushService.disable()
      return
    }
    if (!PushService.enabled || !PushService.scopeMatchesCurrent()) { return }
    const bearer: string = PlatformSessionService.getToken()
    if (bearer === '') { AppStorage.set('pushStatus', 'login'); return }
    if (preview === undefined && Date.now() - PushService.lastSync < 300000) { return }
    const owner: string = PushService.owner
    const profile: string = PushService.profileId
    const generation: number = PushService.generation
    AppStorage.set('pushStatus', 'syncing')
    if (PushService.token === '') {
      const tokenRevision: number = PushService.tokenRevision
      const token: string = await pushService.getToken()
      if (tokenRevision === PushService.tokenRevision) { PushService.token = token }
    }
    if (!PushService.isCurrent(owner, profile, generation)) { return }
    await pushService.bindAppProfileId(pushCommon.AppProfileType.PROFILE_TYPE_APPLICATION_ACCOUNT, profile)
    if (!PushService.isCurrent(owner, profile, generation)) {
      await pushService.unbindAppProfileId(profile)
      return
    }
    const body: PushDeviceRequest = new PushDeviceRequest()
    body.deviceId = PushService.deviceId
    body.pushToken = PushService.token
    body.appProfileId = profile
    body.showPreview = preview === undefined ? PushService.showPreview : preview
    body.instanceId = PushService.instanceId
    if (body.instanceId !== InstanceRegistry.getDefaultInstanceId()) {
      if (!PushService.cloudPollConsent || SessionService.getToken() === '') {
        throw new Error('Cloud polling consent or mailbox login required')
      }
      body.cloudPollConsent = true
      body.mailboxToken = SessionService.getToken()
    }
    let response: ApiResponse
    try {
      response = await ExternalHttpClient.post(Constants.CONTROL_API_URL, '/v1/push/devices',
        JSON.stringify(body), bearer)
    } catch (err) {
      if (err instanceof ApiException && err.code === 409 && PushService.isCurrent(owner, profile, generation)) {
        // A retired/expired profile cannot be resurrected. Retire it locally before the next retry.
        if (!PushService.pendingUnbind.includes(profile)) { PushService.pendingUnbind.push(profile) }
        PushService.profileId = util.generateRandomUUID()
        PushService.persist()
        await PushService.flushUnbinds()
      }
      throw (err as Error)
    }
    const registration: PushRegistration = response.data as PushRegistration
    if (registration === null || registration.deviceId !== body.deviceId || registration.appProfileId !== profile ||
      typeof registration.unregisterToken !== 'string' || registration.unregisterToken === '') {
      await pushService.unbindAppProfileId(profile)
      throw new Error('Invalid push registration')
    }
    PushService.registrations = PushService.registrations.filter((item: PushRegistration): boolean =>
      item.appProfileId !== profile)
    PushService.registrations.push(registration)
    try { PushCredentialStore.write(PushService.registrations) } catch (err) {
      await pushService.unbindAppProfileId(profile)
      await PushService.revoke(registration)
      throw (err as Error)
    }
    if (!PushService.isCurrent(owner, profile, generation)) {
      await pushService.unbindAppProfileId(profile)
      await PushService.revoke(registration)
      return
    }
    if (PushService.showPreview !== body.showPreview) {
      const previous: boolean = PushService.showPreview
      PushService.showPreview = body.showPreview
      try { PushService.persist() } catch (err) {
        PushService.showPreview = previous
        PushService.disable()
        throw (err as Error)
      }
      AppStorage.set('pushShowPreview', PushService.showPreview)
    }
    if (body.pushToken !== PushService.token) {
      // Token rotation can occur while this upload is in flight. Do not throttle the queued rebind.
      PushService.lastSync = 0
      AppStorage.set('pushStatus', 'syncing')
    } else {
      PushService.lastSync = Date.now()
      AppStorage.set('pushStatus', 'on')
    }
  }
}
