import { preferences } from '@kit.ArkData'

import Constants from './Constants'
import { InstanceRegistry } from './InstanceRegistry'
import { MailInstance, PlatformInstance } from './InstanceModels'
import { MailStatsStore } from './MailStatsStore'
import { SecureTokenStore } from './SecureTokenStore'
import { DraftService } from './DraftService'
import { MailDetailCache } from './MailDetailCache'

export class SessionService {
  private static sessionPreferences: preferences.Preferences | null = null
  private static blockedInstanceIds: string[] = []

  static initialize(context: Context): void {
    InstanceRegistry.initialize(context)
    let token: string = ''
    let email: string = ''
    let role: string = 'user'
    let roleName: string = '普通用户'
    let accountId: number = 0
    try {
      SessionService.sessionPreferences = preferences.getPreferencesSync(context, { name: 'cloud_mail_auth' })
      SessionService.blockedInstanceIds = JSON.parse(
        SessionService.sessionPreferences.getSync('pendingTokenMutations', '[]') as string) as string[]
      const activeInstance: MailInstance = InstanceRegistry.getActiveInstance()
      const legacyToken: string = SessionService.sessionPreferences.getSync('token', '') as string
      token = SessionService.getInstanceToken(activeInstance.instanceId)
      if (token === '' && legacyToken !== '' && !SessionService.blockedInstanceIds.includes(activeInstance.instanceId)) {
        token = legacyToken
        SecureTokenStore.saveInstanceToken(activeInstance.instanceId, legacyToken)
        SessionService.sessionPreferences.deleteSync('token')
        SessionService.sessionPreferences.flushSync()
      }
      // Older releases have no marker. A prefetched onboarding token is not an activated mailbox.
      const committed: boolean = SessionService.sessionPreferences.getSync('activeSessionCommitted', true) as boolean
      if (!committed) {
        token = ''
      }
      email = activeInstance.localEmail
      role = activeInstance.localRole
      roleName = activeInstance.localRoleName
      accountId = activeInstance.accountId
      if (email === '') {
        email = SessionService.sessionPreferences.getSync('email', '') as string
        role = SessionService.sessionPreferences.getSync('role', 'user') as string
        roleName = SessionService.sessionPreferences.getSync('roleName', '普通用户') as string
        accountId = SessionService.sessionPreferences.getSync('accountId', 0) as number
        if (email !== '') {
          InstanceRegistry.updateSession(activeInstance.instanceId, email, role, roleName, accountId)
        }
      }
    } catch (err) {
      console.error('initialize session preferences failed')
    }
    AppStorage.setOrCreate('authToken', token)
    AppStorage.setOrCreate('authEmail', email)
    AppStorage.setOrCreate('authRole', role)
    AppStorage.setOrCreate('authRoleName', roleName)
    AppStorage.setOrCreate('currentAccountId', accountId)
    AppStorage.setOrCreate('sessionRevision', 0)
    AppStorage.setOrCreate('instanceRevision', 0)
    SessionService.applyActiveInstanceStorage()
  }

  static saveSession(token: string, email: string, role: string, roleName: string, accountId: number): void {
    DraftService.flushActiveEditor()
    const activeInstanceId: string = InstanceRegistry.getActiveInstanceId()
    SessionService.beginTokenMutation(activeInstanceId)
    try {
      SecureTokenStore.saveInstanceToken(activeInstanceId, token)
      InstanceRegistry.updateSession(activeInstanceId, email, role, roleName, accountId)
      if (SessionService.sessionPreferences === null) { throw new Error('Session storage unavailable') }
      SessionService.sessionPreferences.putSync('email', email)
      SessionService.sessionPreferences.putSync('role', role)
      SessionService.sessionPreferences.putSync('roleName', roleName)
      SessionService.sessionPreferences.putSync('accountId', accountId)
      SessionService.sessionPreferences.putSync('activeSessionCommitted', token !== '')
      SessionService.sessionPreferences.flushSync()
      SessionService.finishTokenMutation(activeInstanceId)
    } catch (err) {
      SessionService.lockActiveSession()
      throw new Error('保存登录状态失败，请检查设备存储后重新登录')
    }
    MailStatsStore.setOwner(email)
    AppStorage.set('authToken', token)
    AppStorage.set('authEmail', email)
    AppStorage.set('authRole', role)
    AppStorage.set('authRoleName', roleName)
    AppStorage.set('currentAccountId', accountId)
    SessionService.applyActiveInstanceStorage()
    SessionService.notifySessionChanged()
  }

  static clearSession(): void {
    SessionService.preserveDraftBeforeSignOut()
    const activeInstanceId: string = InstanceRegistry.getActiveInstanceId()
    SessionService.beginTokenMutation(activeInstanceId)
    MailDetailCache.clear()
    MailStatsStore.reset()
    AppStorage.set('authToken', '')
    AppStorage.set('authEmail', '')
    AppStorage.set('authRole', 'user')
    AppStorage.set('authRoleName', '普通用户')
    AppStorage.set('currentAccountId', 0)
    SecureTokenStore.removeInstanceToken(activeInstanceId)
    InstanceRegistry.updateSession(activeInstanceId, '', 'user', '普通用户', 0)
    SessionService.notifySessionChanged()
    if (SessionService.sessionPreferences === null) {
      return
    }
    try {
      SessionService.sessionPreferences.deleteSync('email')
      SessionService.sessionPreferences.deleteSync('role')
      SessionService.sessionPreferences.deleteSync('roleName')
      SessionService.sessionPreferences.deleteSync('accountId')
      SessionService.sessionPreferences.putSync('activeSessionCommitted', false)
      SessionService.sessionPreferences.flushSync()
      SessionService.finishTokenMutation(activeInstanceId)
    } catch (err) {
      throw new Error('退出状态保存失败，请检查设备存储后重试')
    }
  }

  static clearAllSessions(): void {
    SessionService.preserveDraftBeforeSignOut()
    MailDetailCache.clear()
    const instances: MailInstance[] = InstanceRegistry.getInstances()
    for (let index = 0; index < instances.length; index++) {
      SessionService.beginTokenMutation(instances[index].instanceId)
    }
    SessionService.lockActiveSession()
    for (let index = 0; index < instances.length; index++) {
      SecureTokenStore.removeInstanceToken(instances[index].instanceId)
      if (instances[index].instanceId === InstanceRegistry.getDefaultInstanceId()) {
        InstanceRegistry.updateSession(instances[index].instanceId, '', 'user', '普通用户', 0, 'MEMBER')
      } else {
        InstanceRegistry.remove(instances[index].instanceId)
      }
    }
    InstanceRegistry.setActiveInstance(InstanceRegistry.getDefaultInstanceId())
    MailStatsStore.reset()
    AppStorage.set('authToken', '')
    AppStorage.set('authEmail', '')
    AppStorage.set('authRole', 'user')
    AppStorage.set('authRoleName', '普通用户')
    AppStorage.set('currentAccountId', 0)
    SessionService.applyActiveInstanceStorage()
    SessionService.notifySessionChanged()
    SessionService.notifyInstanceChanged()
    if (SessionService.sessionPreferences === null) {
      return
    }
    try {
      SessionService.sessionPreferences.clearSync()
      SessionService.sessionPreferences.putSync('activeSessionCommitted', false)
      SessionService.sessionPreferences.flushSync()
      SessionService.blockedInstanceIds = []
    } catch (err) {
      // Keep the durable guard if clearing preferences fails after token revocation.
      SessionService.sessionPreferences.putSync('pendingTokenMutations', JSON.stringify(SessionService.blockedInstanceIds))
      throw new Error('退出状态保存失败，请检查设备存储后重试')
    }
  }

  static getToken(): string {
    const token: string | undefined = AppStorage.get('authToken') as string | undefined
    return token === undefined ? '' : token
  }

  static getApiBaseUrl(): string {
    const instance: MailInstance = InstanceRegistry.getActiveInstance()
    return instance.apiBaseUrl === '' ? Constants.API_URL : instance.apiBaseUrl
  }

  static getActiveInstanceId(): string {
    return InstanceRegistry.getActiveInstanceId()
  }

  static getActiveMailDomain(): string {
    const instance: MailInstance = InstanceRegistry.getActiveInstance()
    const email: string = instance.localEmail
    const separator: number = email.lastIndexOf('@')
    if (separator > 0 && separator < email.length - 1) {
      return email.substring(separator)
    }
    return Constants.MAIL_DOMAIN
  }

  static switchInstance(instanceId: string): boolean {
    const instance: MailInstance | null = InstanceRegistry.find(instanceId)
    const token: string = SessionService.getInstanceToken(instanceId)
    if (instance === null || token === '') {
      return false
    }
    // A rejected switch must leave the current mailbox, editor and cache untouched.
    DraftService.flushActiveEditor()
    if (!InstanceRegistry.setActiveInstance(instanceId)) {
      return false
    }
    MailDetailCache.clear()
    AppStorage.set('authToken', token)
    AppStorage.set('authEmail', instance.localEmail)
    AppStorage.set('authRole', instance.localRole)
    AppStorage.set('authRoleName', instance.localRoleName)
    AppStorage.set('currentAccountId', instance.accountId)
    MailStatsStore.setOwner(instance.localEmail)
    SessionService.persistActivation(true)
    SessionService.applyActiveInstanceStorage()
    SessionService.notifySessionChanged()
    SessionService.notifyInstanceChanged()
    return true
  }

  static saveInstanceSession(instance: MailInstance, token: string): void {
    SessionService.beginTokenMutation(instance.instanceId)
    try {
      SecureTokenStore.saveInstanceToken(instance.instanceId, token)
      InstanceRegistry.save(instance)
      SessionService.finishTokenMutation(instance.instanceId)
    } catch (err) {
      if (instance.instanceId === SessionService.getActiveInstanceId()) { SessionService.lockActiveSession() }
      throw new Error('保存邮箱登录状态失败，请检查设备存储后重试')
    }
  }

  // Server-side account deletion affects one mailbox, not the other signed-in services.
  static clearMailboxSession(instanceId: string): boolean {
    const wasActive: boolean = InstanceRegistry.getActiveInstanceId() === instanceId
    if (wasActive) {
      SessionService.clearSession()
    } else {
      SessionService.beginTokenMutation(instanceId)
      SecureTokenStore.removeInstanceToken(instanceId)
    }
    InstanceRegistry.updateSession(instanceId, '', 'user', '普通用户', 0, 'MEMBER')
    if (instanceId !== InstanceRegistry.getDefaultInstanceId()) {
      InstanceRegistry.remove(instanceId)
    }
    if (wasActive) {
      const instances: MailInstance[] = InstanceRegistry.getInstances()
      for (let index = 0; index < instances.length; index++) {
        if (SessionService.getInstanceToken(instances[index].instanceId) !== '' &&
          SessionService.switchInstance(instances[index].instanceId)) {
          return true
        }
      }
      InstanceRegistry.setActiveInstance(InstanceRegistry.getDefaultInstanceId())
      SessionService.applyActiveSession()
    } else {
      SessionService.applyActiveInstanceStorage()
      SessionService.notifyInstanceChanged()
    }
    return SessionService.getToken() !== ''
  }

  static removeInstanceSession(instanceId: string): boolean {
    if (instanceId === InstanceRegistry.getDefaultInstanceId()) {
      return false
    }
    const wasActive: boolean = InstanceRegistry.getActiveInstanceId() === instanceId
    if (wasActive) {
      DraftService.flushActiveEditor()
      MailDetailCache.clear()
    }
    SessionService.beginTokenMutation(instanceId)
    if (wasActive) { SessionService.lockActiveSession() }
    SecureTokenStore.removeInstanceToken(instanceId)
    const removed: boolean = InstanceRegistry.remove(instanceId)
    if (removed) {
      if (wasActive) {
        SessionService.applyActiveSession()
      } else {
        SessionService.applyActiveInstanceStorage()
        SessionService.notifyInstanceChanged()
      }
    }
    return removed
  }

  static synchronizeInstanceMetadata(instances: PlatformInstance[]): void {
    let changed: boolean = false
    for (let index = 0; index < instances.length; index++) {
      if (InstanceRegistry.updateMetadata(
        instances[index].instanceId,
        instances[index].displayName,
        instances[index].apiBaseUrl,
        instances[index].originHost)) {
        changed = true
      }
    }
    if (changed) {
      SessionService.applyActiveInstanceStorage()
      SessionService.notifyInstanceChanged()
    }
  }

  static updateInstanceMetadata(instanceId: string, displayName: string): void {
    if (!InstanceRegistry.updateMetadata(instanceId, displayName)) {
      return
    }
    SessionService.applyActiveInstanceStorage()
    SessionService.notifyInstanceChanged()
  }

  static getInstanceToken(instanceId: string): string {
    if (SessionService.blockedInstanceIds.includes(instanceId)) { return '' }
    return SecureTokenStore.getInstanceToken(instanceId)
  }

  private static beginTokenMutation(instanceId: string): void {
    if (SessionService.sessionPreferences === null) { throw new Error('Session storage unavailable') }
    if (!SessionService.blockedInstanceIds.includes(instanceId)) {
      SessionService.blockedInstanceIds.push(instanceId)
    }
    SessionService.sessionPreferences.putSync('pendingTokenMutations', JSON.stringify(SessionService.blockedInstanceIds))
    SessionService.sessionPreferences.flushSync()
  }

  private static finishTokenMutation(instanceId: string): void {
    if (SessionService.sessionPreferences === null) { throw new Error('Session storage unavailable') }
    const remaining: string[] = SessionService.blockedInstanceIds.filter((id: string): boolean => id !== instanceId)
    SessionService.sessionPreferences.putSync('pendingTokenMutations', JSON.stringify(remaining))
    SessionService.sessionPreferences.flushSync()
    SessionService.blockedInstanceIds = remaining
  }

  private static lockActiveSession(): void {
    AppStorage.set('authToken', '')
    AppStorage.set('authEmail', '')
    AppStorage.set('authRole', 'user')
    AppStorage.set('authRoleName', '普通用户')
    AppStorage.set('currentAccountId', 0)
    MailDetailCache.clear()
    MailStatsStore.reset()
    SessionService.notifySessionChanged()
  }

  private static notifySessionChanged(): void {
    const revision: number | undefined = AppStorage.get('sessionRevision') as number | undefined
    AppStorage.set('sessionRevision', revision === undefined ? 1 : revision + 1)
  }

  private static preserveDraftBeforeSignOut(): void {
    try {
      DraftService.flushActiveEditor()
    } catch (err) {
      // The editor reports the failed save. An expired/revoked session must still be cleared.
      console.error('could not flush draft before signing out')
    }
  }

  private static applyActiveSession(): void {
    const instance: MailInstance = InstanceRegistry.getActiveInstance()
    const token: string = SessionService.getInstanceToken(instance.instanceId)
    AppStorage.set('authToken', token)
    AppStorage.set('authEmail', instance.localEmail)
    AppStorage.set('authRole', instance.localRole)
    AppStorage.set('authRoleName', instance.localRoleName)
    AppStorage.set('currentAccountId', instance.accountId)
    MailStatsStore.setOwner(instance.localEmail)
    SessionService.persistActivation(token !== '')
    SessionService.applyActiveInstanceStorage()
    SessionService.notifySessionChanged()
    SessionService.notifyInstanceChanged()
  }

  private static persistActivation(committed: boolean): void {
    if (SessionService.sessionPreferences === null) {
      return
    }
    try {
      SessionService.sessionPreferences.putSync('activeSessionCommitted', committed)
      SessionService.sessionPreferences.flushSync()
    } catch (err) {
      console.error('save mailbox activation state failed')
    }
  }

  private static notifyInstanceChanged(): void {
    const revision: number | undefined = AppStorage.get('instanceRevision') as number | undefined
    AppStorage.set('instanceRevision', revision === undefined ? 1 : revision + 1)
  }

  private static applyActiveInstanceStorage(): void {
    const instance: MailInstance = InstanceRegistry.getActiveInstance()
    AppStorage.setOrCreate('activeInstanceId', instance.instanceId)
    AppStorage.setOrCreate('activeInstanceName', instance.displayName)
    AppStorage.setOrCreate('activeInstanceApiBaseUrl', instance.apiBaseUrl)
    AppStorage.set('activeInstanceId', instance.instanceId)
    AppStorage.set('activeInstanceName', instance.displayName)
    AppStorage.set('activeInstanceApiBaseUrl', instance.apiBaseUrl)
  }
}
