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
import { MailInstance } from './InstanceModels'
import { PushCredentialStore } from './PushCredentialStore'
import { PushCloudStatus, PushDeviceRequest, PushOpenTarget, PushRegistration, PushRevokeRequest,
  PushSubscription } from './PushModels'
import { DiagnosticStage, DiagnosticStore } from './DiagnosticStore'

export class PushService {
  private static settings: preferences.Preferences | null = null
  private static deviceId: string = ''
  private static subscriptions: PushSubscription[] = []
  private static registrations: PushRegistration[] = []
  private static pendingUnbind: string[] = []
  private static generation: number = 0
  private static token: string = ''
  private static tokenRevision: number = 0
  private static queue: Promise<void> = Promise.resolve()
  private static pendingOpen: PushOpenTarget | null = null
  private static ready: boolean = false
  private static forceRefreshPending: boolean = false
  private static listener: (token: string) => void = (token: string): void => {
    PushService.tokenRevision++
    PushService.token = token
    for (let index = 0; index < PushService.subscriptions.length; index++) {
      PushService.subscriptions[index].lastSync = 0
    }
    PushService.refresh()
  }

  static initialize(context: common.UIAbilityContext, ability: UIAbility): void {
    PushService.ready = false
    PushService.subscriptions = []
    PushService.registrations = []
    PushService.token = ''
    AppStorage.setOrCreate('pushEnabled', false)
    AppStorage.setOrCreate('pushStatus', 'off')
    AppStorage.setOrCreate('pushOpenRevision', 0)
    AppStorage.setOrCreate('pushShowPreview', true)
    AppStorage.setOrCreate('pushIsPolling', false)
    AppStorage.setOrCreate('pushCloudMode', '')
    AppStorage.setOrCreate('pushLastSuccessAt', 0)
    AppStorage.setOrCreate('pushNextRetryAt', 0)
    AppStorage.setOrCreate('pushCheckedAt', 0)
    AppStorage.setOrCreate('pushFailures', 0)
    AppStorage.setOrCreate('pushPendingDeliveries', 0)
    try {
      PushService.settings = preferences.getPreferencesSync(context, { name: 'cloud_mail_push' })
      PushService.deviceId = PushService.settings.getSync('deviceId', '') as string
      if (PushService.deviceId === '') { PushService.deviceId = util.generateRandomUUID() }
      PushService.pendingUnbind = JSON.parse(PushService.settings.getSync('pendingUnbind', '[]') as string) as string[]
      try { PushService.registrations = PushCredentialStore.read() } catch (err) {
        if ((err as BusinessError).code !== 24000002) { throw (err as Error) }
      }
      const disabled: boolean = PushCredentialStore.isDisabled()
      const saved: PushSubscription[] | null = PushCredentialStore.readSubscriptions()
      if (saved !== null) {
        for (let index = 0; index < saved.length; index++) {
          const item: PushSubscription = saved[index]
          if (typeof item.profileId !== 'string' || typeof item.owner !== 'string' ||
            typeof item.instanceId !== 'string' || typeof item.mailboxOwner !== 'string' ||
            typeof item.showPreview !== 'boolean' || typeof item.cloudPollConsent !== 'boolean') {
            throw new Error('Invalid notification consent')
          }
          item.lastSync = 0
          item.lastStatusCheck = 0
          item.status = 'syncing'
          item.cloud = new PushCloudStatus()
          if (!disabled && PushService.registrations.some((row: PushRegistration): boolean =>
            row.appProfileId === item.profileId && row.deviceId === PushService.deviceId && row.expiresAt > 0)) {
            PushService.subscriptions.push(item)
          } else { PushService.queueUnbind(item.profileId) }
        }
      } else {
        // Migrate only locally proven consent, never an enabled preference backup.
        const profile: string = PushService.settings.getSync('profileId', '') as string
        if (profile !== '') {
          const item: PushSubscription = new PushSubscription()
          item.profileId = profile
          item.owner = PushService.settings.getSync('owner', '') as string
          item.instanceId = PushService.settings.getSync('instanceId', '') as string
          item.mailboxOwner = PushService.settings.getSync('mailboxOwner', '') as string
          item.showPreview = PushService.settings.getSync('showPreview', true) as boolean
          item.cloudPollConsent = PushService.settings.getSync('cloudPollConsent', false) as boolean
          if (!disabled && PushService.settings.getSync('enabled', false) === true &&
            PushService.registrations.some((row: PushRegistration): boolean =>
              row.appProfileId === profile && row.deviceId === PushService.deviceId)) {
            PushService.subscriptions.push(item)
          } else { PushService.queueUnbind(profile) }
        }
      }
      if (PushService.registrations.length === 0 && PushCredentialStore.readDeviceId() !== PushService.deviceId) {
        PushService.deviceId = util.generateRandomUUID()
      }
      // Retire interrupted/legacy profiles durably before recording migration.
      PushService.settings.putSync('pendingUnbind', JSON.stringify(PushService.pendingUnbind))
      PushService.settings.flushSync()
      PushCredentialStore.writeSubscriptions(PushService.subscriptions)
      PushService.persist()
      PushService.ready = true
      PushService.publish()
      pushService.on('tokenUpdate', ability, PushService.listener)
    } catch (err) {
      AppStorage.set('pushStatus', 'error')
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
    const owner: string = PlatformSessionService.getHuaweiUserId()
    const instanceId: string = SessionService.getActiveInstanceId()
    const mailboxOwner: string = PushService.currentMailboxOwner()
    if (!PushService.ready || PlatformSessionService.getToken() === '' || owner === '') {
      throw new Error('Push platform login required')
    }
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
    const previousSubscriptions: PushSubscription[] = PushService.subscriptions.slice()
    let item: PushSubscription | null = PushService.current()
    if (item === null) {
      if (PushService.subscriptions.length >= 10) { throw new Error('Push mailbox limit reached') }
      item = new PushSubscription()
      item.owner = owner
      item.profileId = util.generateRandomUUID()
      item.instanceId = instanceId
      item.mailboxOwner = mailboxOwner
      item.cloudPollConsent = polling && cloudPollConsent
      PushService.subscriptions.push(item)
    }
    item.lastSync = 0
    try {
      PushCredentialStore.writeDeviceId(PushService.deviceId)
      PushCredentialStore.writeSubscriptions(PushService.subscriptions)
      PushService.persist()
      PushCredentialStore.setDisabled(false)
    } catch (err) {
      // Enrollment storage failed before native binding/upload. Roll back only
      // this new consent; do not turn off healthy, independently opted-in mailboxes.
      PushService.subscriptions = previousSubscriptions
      try {
        PushCredentialStore.writeSubscriptions(previousSubscriptions)
        if (previousSubscriptions.length === 0) { PushCredentialStore.setDisabled(true) }
      } catch (rollbackError) { PushService.disableAll() }
      try { PushService.persist() } catch (preferenceError) { console.error('Push preference save failed') }
      PushService.publish()
      throw (err as Error)
    }
    PushService.publish()
    const selected: PushSubscription = item
    try {
      await PushService.enqueue((): Promise<void> => PushService.synchronize(selected, undefined, true))
    } catch (err) {
      if (PushService.isLive(selected)) { selected.status = 'error' }
      PushService.publish()
      throw (err as Error)
    }
  }

  static async setShowPreview(showPreview: boolean): Promise<void> {
    const item: PushSubscription | null = PushService.current()
    if (!PushService.ready || item === null || PlatformSessionService.getToken() === '') {
      throw new Error('Push session required')
    }
    if (showPreview === item.showPreview) { return }
    try {
      await PushService.enqueue(async (): Promise<void> => {
        if (!PushService.isLive(item)) { throw new Error('Push login changed') }
        await PushService.synchronize(item, showPreview, true)
        if (!PushService.isLive(item) || item.showPreview !== showPreview) {
          throw new Error('Push preview not synchronized')
        }
      })
    } catch (err) {
      if (PushService.isLive(item)) {
        // An ambiguous content-reveal request cannot leave the UI claiming privacy.
        if (showPreview) { PushService.remove(item) } else { item.status = 'error' }
      }
      PushService.publish()
      PushService.refresh()
      throw (err as Error)
    }
  }

  // Settings affects this mailbox; global sign-out calls disableAll.
  static disable(): void {
    PushService.generation++
    const item: PushSubscription | null = PushService.current()
    if (item !== null) { PushService.remove(item) }
    PushService.pendingOpen = null
    PushService.publish()
    PushService.flushUnbinds().catch(() => { PushService.publish() })
    PushService.refresh()
  }

  static disableAll(): void {
    PushService.generation++
    for (let index = 0; index < PushService.subscriptions.length; index++) {
      PushService.queueUnbind(PushService.subscriptions[index].profileId)
    }
    PushService.subscriptions = []
    PushService.pendingOpen = null
    try { PushCredentialStore.setDisabled(true) } catch (err) { console.error('Push off guard save failed') }
    try { PushCredentialStore.writeSubscriptions([]) } catch (err) { console.error('Push consent removal failed') }
    try { PushService.persist() } catch (err) { console.error('Push preference save failed') }
    PushService.publish()
    PushService.flushUnbinds().catch(() => { PushService.publish() })
    PushService.refresh()
  }

  static refresh(force: boolean = false): void {
    if (!PushService.ready) { return }
    if (force && PushService.forceRefreshPending) { return }
    if (force) { PushService.forceRefreshPending = true }
    // Viewing another mailbox keeps its independently authorized peers alive.
    const removed: PushSubscription[] = []
    for (const item of PushService.subscriptions) {
      try {
        if (!PushService.identityMatches(item)) { removed.push(item) }
      } catch (err) {
        // A temporarily unreadable secure store is not evidence of logout.
        // Retain consent, skip this mailbox, and let other mailboxes synchronize.
        item.status = 'error'
        DiagnosticStore.error(DiagnosticStage.PUSH, err)
      }
    }
    for (let index = 0; index < removed.length; index++) { PushService.remove(removed[index]) }
    if (force) {
      const current: PushSubscription | null = PushService.current()
      if (current !== null) { current.status = 'syncing' }
    }
    PushService.publish()
    PushService.enqueue(async (): Promise<void> => {
      await PushService.cleanup()
      if (PushService.subscriptions.length > 0 && !await notificationManager.isNotificationEnabled()) {
        PushService.disableAll()
        if (force) { PushService.forceRefreshPending = false }
        return
      }
      const items: PushSubscription[] = PushService.subscriptions.slice()
      for (let index = 0; index < items.length; index++) {
        try { await PushService.synchronize(items[index], undefined, force) } catch (err) {
          if (PushService.subscriptions.includes(items[index])) { items[index].status = 'error' }
          if (!(err instanceof ApiException)) { DiagnosticStore.error(DiagnosticStage.PUSH, err) }
        }
      }
      if (force) { PushService.forceRefreshPending = false }
      PushService.publish()
    }).catch((err: Error) => {
      if (force) { PushService.forceRefreshPending = false }
      if (PushService.current() !== null) { AppStorage.set('pushStatus', 'error') } else { PushService.publish() }
      if (!(err instanceof ApiException)) { DiagnosticStore.error(DiagnosticStage.PUSH, err) }
    })
  }

  static currentProfileId(): string { return PushService.ready ? PushService.current()?.profileId ?? '' : '' }

  static activateOpenTarget(target: PushOpenTarget): boolean {
    if (!PushService.ready) { return false }
    const item: PushSubscription | undefined = PushService.subscriptions.find((row: PushSubscription): boolean =>
      PushOpenTarget.matches(target, row.profileId, row.instanceId, row.mailboxOwner))
    if (item === undefined) { return false }
    try {
      if (!PushService.isLive(item)) { return false }
      if (SessionService.getActiveInstanceId() !== item.instanceId) {
        if (!SessionService.switchInstance(item.instanceId)) { return false }
      }
    } catch (err) { DiagnosticStore.error(DiagnosticStage.PUSH, err); return false }
    PushService.publish()
    return PushService.currentProfileId() === item.profileId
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

  private static currentMailboxOwner(): string {
    return ((AppStorage.get('authEmail') as string | undefined) ?? '').trim().toLowerCase()
  }

  private static identityMatches(item: PushSubscription): boolean {
    if (item.owner === '' || item.owner !== PlatformSessionService.getHuaweiUserId()) { return false }
    if (item.instanceId === SessionService.getActiveInstanceId()) {
      return SessionService.getToken() !== '' && item.mailboxOwner === PushService.currentMailboxOwner()
    }
    const instance: MailInstance | null = InstanceRegistry.find(item.instanceId)
    return instance !== null && instance.localEmail.trim().toLowerCase() === item.mailboxOwner &&
      SessionService.getInstanceToken(item.instanceId) !== ''
  }

  private static isLive(item: PushSubscription): boolean {
    return PushService.subscriptions.includes(item) && PushService.identityMatches(item)
  }

  private static current(): PushSubscription | null {
    return PushService.subscriptions.find((item: PushSubscription): boolean =>
      item.instanceId === SessionService.getActiveInstanceId() &&
      item.mailboxOwner === PushService.currentMailboxOwner() && PushService.identityMatches(item)) ?? null
  }

  private static publish(): void {
    const item: PushSubscription | null = PushService.current()
    const cloud: PushCloudStatus = item?.cloud ?? new PushCloudStatus()
    AppStorage.set('pushEnabled', item !== null)
    AppStorage.set('pushShowPreview', item?.showPreview ?? true)
    AppStorage.set('pushIsPolling', item !== null && item.instanceId !== InstanceRegistry.getDefaultInstanceId())
    AppStorage.set('pushStatus', item?.status ??
      (PushService.pendingUnbind.length > 0 || PushService.registrations.some((row: PushRegistration): boolean =>
        !PushService.subscriptions.some((sub: PushSubscription): boolean => sub.profileId === row.appProfileId))
        ? 'pending_off' : 'off'))
    AppStorage.set('pushCloudMode', cloud.mode)
    AppStorage.set('pushLastSuccessAt', cloud.lastSuccessAt)
    AppStorage.set('pushNextRetryAt', cloud.nextRetryAt)
    AppStorage.set('pushCheckedAt', cloud.checkedAt)
    AppStorage.set('pushFailures', cloud.failures)
    AppStorage.set('pushPendingDeliveries', cloud.pendingDeliveries)
  }

  private static persist(): void {
    if (PushService.settings === null) { return }
    const item: PushSubscription | null = PushService.current()
    // Legacy fields are a UI snapshot only; secure v2 consent is authoritative.
    PushService.settings.putSync('deviceId', PushService.deviceId)
    PushService.settings.putSync('owner', item?.owner ?? '')
    PushService.settings.putSync('profileId', item?.profileId ?? '')
    PushService.settings.putSync('enabled', item !== null)
    PushService.settings.putSync('showPreview', item?.showPreview ?? true)
    PushService.settings.putSync('instanceId', item?.instanceId ?? '')
    PushService.settings.putSync('mailboxOwner', item?.mailboxOwner ?? '')
    PushService.settings.putSync('cloudPollConsent', item?.cloudPollConsent ?? false)
    PushService.settings.putSync('pendingUnbind', JSON.stringify(PushService.pendingUnbind))
    PushService.settings.flushSync()
  }

  private static queueUnbind(profile: string): void {
    if (profile !== '' && !PushService.pendingUnbind.includes(profile)) { PushService.pendingUnbind.push(profile) }
  }

  private static remove(item: PushSubscription): void {
    PushService.queueUnbind(item.profileId)
    PushService.subscriptions = PushService.subscriptions.filter((row: PushSubscription): boolean => row !== item)
    try {
      PushCredentialStore.writeSubscriptions(PushService.subscriptions)
      if (PushService.subscriptions.length === 0) { PushCredentialStore.setDisabled(true) }
      PushService.persist()
    } catch (err) {
      // A failed per-mailbox tombstone cannot revive consent after restart.
      PushService.disableAll()
    }
  }

  private static async flushUnbinds(): Promise<void> {
    const pending: string[] = PushService.pendingUnbind.slice()
    let failed: boolean = false
    for (let index = 0; index < pending.length; index++) {
      try {
        await pushService.unbindAppProfileId(pending[index])
        PushService.pendingUnbind = PushService.pendingUnbind.filter((value: string): boolean => value !== pending[index])
        PushService.persist()
      } catch (err) { failed = true }
    }
    if (failed) { throw new Error('Push local unbinding pending') }
  }

  private static async revoke(registration: PushRegistration): Promise<void> {
    const body: PushRevokeRequest = new PushRevokeRequest()
    body.deviceId = registration.deviceId
    body.appProfileId = registration.appProfileId
    body.unregisterToken = registration.unregisterToken
    await ExternalHttpClient.post(Constants.CONTROL_API_URL, '/v1/push/devices/revoke', JSON.stringify(body))
    const next: PushRegistration[] = PushService.registrations.filter((item: PushRegistration): boolean =>
      item.appProfileId !== registration.appProfileId)
    PushCredentialStore.write(next)
    PushService.registrations = next
  }

  private static async cleanup(): Promise<void> {
    // Local display protection and cloud credential deletion are independent.
    // A broken SDK must not retain a reachable cloud polling credential.
    try { await PushService.flushUnbinds() } catch (err) { console.error('Push local unbinding pending') }
    const stale: PushRegistration[] = PushService.registrations.filter((item: PushRegistration): boolean =>
      !PushService.subscriptions.some((row: PushSubscription): boolean => row.profileId === item.appProfileId))
    for (let index = 0; index < stale.length; index++) {
      try { await PushService.revoke(stale[index]) } catch (err) { console.error('Push cloud revocation pending') }
    }
  }

  private static async checkStatus(item: PushSubscription, bearer: string, force: boolean): Promise<void> {
    if (!force && Date.now() - item.lastStatusCheck < 30000) { return }
    const response: ApiResponse = await ExternalHttpClient.get(Constants.CONTROL_API_URL,
      '/v1/push/status?deviceId=' + encodeURIComponent(PushService.deviceId) +
        '&appProfileId=' + encodeURIComponent(item.profileId), bearer)
    if (!PushService.isLive(item)) { return }
    const cloud: PushCloudStatus = response.data as PushCloudStatus
    if (cloud === null || !['ACTIVE', 'AUTH_REQUIRED', 'REVOKED', 'EXPIRED', 'NOT_FOUND'].includes(cloud.state) ||
      !Number.isFinite(cloud.checkedAt) || cloud.checkedAt <= 0 ||
      !Number.isFinite(cloud.lastSuccessAt) || cloud.lastSuccessAt < 0 ||
      !Number.isFinite(cloud.nextRetryAt) || cloud.nextRetryAt < 0 ||
      !Number.isSafeInteger(cloud.failures) || cloud.failures < 0 ||
      !Number.isSafeInteger(cloud.pendingDeliveries) || cloud.pendingDeliveries < 0 ||
      !['direct', 'poll', 'webhook'].includes(cloud.mode)) { throw new Error('Invalid push status') }
    item.cloud = cloud
    item.lastStatusCheck = Date.now()
    if (cloud.state === 'AUTH_REQUIRED') { item.status = 'auth_required' }
    else if (cloud.state !== 'ACTIVE') { item.status = 'expired'; item.lastSync = 0 }
    else if (cloud.failures > 0) { item.status = 'retrying' }
    else { item.status = 'on' }
    PushService.publish()
  }

  private static async synchronize(item: PushSubscription, preview: boolean | undefined = undefined,
    force: boolean = false): Promise<void> {
    if (!PushService.ready || !PushService.isLive(item)) { return }
    await PushService.cleanup()
    if (!await notificationManager.isNotificationEnabled()) { PushService.disableAll(); return }
    if (!PushService.isLive(item)) { return }
    const bearer: string = PlatformSessionService.getToken()
    if (bearer === '') { item.status = 'login'; PushService.publish(); return }
    const registered: boolean = PushService.registrations.some((row: PushRegistration): boolean =>
      row.appProfileId === item.profileId && row.expiresAt > 0)
    if (registered && preview === undefined) {
      await PushService.checkStatus(item, bearer, force)
      if (!PushService.isLive(item)) { return }
      if (!force && item.cloud.state === 'AUTH_REQUIRED') { return }
      if (!force && Date.now() - item.lastSync < 300000) { return }
    }
    const profile: string = item.profileId
    item.status = 'syncing'
    PushService.publish()
    if (PushService.token === '') {
      const revision: number = PushService.tokenRevision
      const token: string = await pushService.getToken()
      if (revision === PushService.tokenRevision) { PushService.token = token }
    }
    if (!PushService.isLive(item)) { return }
    // Persist a narrow revoke-only proof BEFORE any remote side effect. Even a
    // lost enrollment response followed by offline logout can then be revoked.
    let prepared: PushRegistration | undefined = PushService.registrations.find((row: PushRegistration): boolean =>
      row.appProfileId === profile)
    if (prepared === undefined) {
      prepared = new PushRegistration()
      prepared.deviceId = PushService.deviceId
      prepared.appProfileId = profile
      prepared.unregisterToken = util.generateRandomUUID().replace(/-/g, '') +
        util.generateRandomUUID().replace(/-/g, '')
      const next: PushRegistration[] = PushService.registrations.slice()
      next.push(prepared)
      PushCredentialStore.write(next)
      PushService.registrations = next
    }
    await pushService.bindAppProfileId(pushCommon.AppProfileType.PROFILE_TYPE_APPLICATION_ACCOUNT, profile)
    if (!PushService.isLive(item)) { await pushService.unbindAppProfileId(profile); return }
    const body: PushDeviceRequest = new PushDeviceRequest()
    body.deviceId = PushService.deviceId
    body.pushToken = PushService.token
    body.appProfileId = profile
    body.unregisterToken = prepared.unregisterToken
    body.showPreview = preview === undefined ? item.showPreview : preview
    body.instanceId = item.instanceId
    if (body.instanceId !== InstanceRegistry.getDefaultInstanceId()) {
      const mailboxToken: string = item.instanceId === SessionService.getActiveInstanceId() ?
        SessionService.getToken() : SessionService.getInstanceToken(item.instanceId)
      if (!item.cloudPollConsent || mailboxToken === '') { throw new Error('Cloud polling consent required') }
      body.cloudPollConsent = true
      body.mailboxToken = mailboxToken
    }
    let response: ApiResponse
    try {
      response = await ExternalHttpClient.post(Constants.CONTROL_API_URL, '/v1/push/devices',
        JSON.stringify(body), bearer)
    } catch (err) {
      if (err instanceof ApiException && err.code === 409 && PushService.isLive(item)) {
        PushService.queueUnbind(profile)
        item.profileId = util.generateRandomUUID()
        item.lastSync = 0
        item.lastStatusCheck = 0
        try { PushCredentialStore.writeSubscriptions(PushService.subscriptions); PushService.persist() }
        catch (saveError) { PushService.disableAll() }
        await PushService.flushUnbinds()
      }
      throw (err as Error)
    }
    const registration: PushRegistration = response.data as PushRegistration
    if (registration === null || registration.deviceId !== body.deviceId || registration.appProfileId !== profile ||
      registration.unregisterToken !== prepared.unregisterToken ||
      !Number.isFinite(registration.expiresAt) || registration.expiresAt <= Date.now()) {
      await pushService.unbindAppProfileId(profile)
      throw new Error('Invalid push registration')
    }
    PushService.registrations = PushService.registrations.filter((row: PushRegistration): boolean =>
      row.appProfileId !== profile)
    PushService.registrations.push(registration)
    try { PushCredentialStore.write(PushService.registrations) } catch (err) {
      await pushService.unbindAppProfileId(profile)
      await PushService.revoke(registration)
      throw (err as Error)
    }
    if (!PushService.isLive(item)) {
      await pushService.unbindAppProfileId(profile)
      await PushService.revoke(registration)
      return
    }
    if (item.showPreview !== body.showPreview) {
      const previous: boolean = item.showPreview
      item.showPreview = body.showPreview
      try { PushCredentialStore.writeSubscriptions(PushService.subscriptions); PushService.persist() } catch (err) {
        item.showPreview = previous
        PushService.remove(item)
        throw (err as Error)
      }
    }
    if (body.pushToken !== PushService.token) {
      item.lastSync = 0
      item.status = 'syncing'
    } else {
      item.lastSync = Date.now()
      // Enrollment alone is not evidence of cloud-poller health.
      item.lastStatusCheck = 0
      await PushService.checkStatus(item, bearer, true)
    }
    PushService.publish()
  }
}
