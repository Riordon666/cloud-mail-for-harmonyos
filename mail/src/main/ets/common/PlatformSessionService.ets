import { preferences } from '@kit.ArkData'

import { PlatformLoginPayload, PlatformUser } from './InstanceModels'
import { SecureTokenStore } from './SecureTokenStore'

export class PlatformSessionService {
  private static platformPreferences: preferences.Preferences | null = null
  private static tokenBlocked: boolean = false

  static initialize(context: Context): void {
    let role: string = 'MEMBER'
    let nickName: string = ''
    let avatarUrl: string = ''
    let huaweiUserId: string = ''
    let reauthRequired: boolean = false
    let token: string = ''
    try {
      PlatformSessionService.platformPreferences = preferences.getPreferencesSync(
        context, { name: 'cloud_mail_platform' })
      role = PlatformSessionService.platformPreferences.getSync('role', 'MEMBER') as string
      nickName = PlatformSessionService.platformPreferences.getSync('nickName', '') as string
      avatarUrl = PlatformSessionService.platformPreferences.getSync('avatarUrl', '') as string
      huaweiUserId = PlatformSessionService.platformPreferences.getSync('huaweiUserId', '') as string
      reauthRequired = PlatformSessionService.platformPreferences.getSync('reauthRequired', false) as boolean
      PlatformSessionService.tokenBlocked = PlatformSessionService.platformPreferences.getSync('pendingTokenMutation', false) as boolean
      token = PlatformSessionService.tokenBlocked ? '' : SecureTokenStore.getPlatformToken()
    } catch (err) {
      console.error('initialize platform session failed')
    }
    AppStorage.setOrCreate('platformToken', token)
    AppStorage.setOrCreate('platformRole', role)
    AppStorage.setOrCreate('platformNickName', nickName)
    AppStorage.setOrCreate('platformAvatarUrl', avatarUrl)
    AppStorage.setOrCreate('platformHuaweiUserId', huaweiUserId)
    AppStorage.setOrCreate('platformReauthRequired', reauthRequired ||
      (huaweiUserId !== '' && token === ''))
    AppStorage.setOrCreate('platformRevision', 0)
  }

  static save(payload: PlatformLoginPayload): void {
    PlatformSessionService.setTokenBlocked(true)
    try {
      SecureTokenStore.savePlatformToken(payload.token)
      PlatformSessionService.applyUser(payload.user)
      PlatformSessionService.setReauthorizationRequired(false)
      PlatformSessionService.setTokenBlocked(false)
    } catch (err) {
      AppStorage.set('platformToken', '')
      AppStorage.set('platformRole', 'MEMBER')
      AppStorage.set('platformNickName', '')
      AppStorage.set('platformAvatarUrl', '')
      AppStorage.set('platformHuaweiUserId', '')
      AppStorage.set('platformReauthRequired', true)
      PlatformSessionService.notifyChanged()
      throw new Error('保存华为登录状态失败，请检查设备存储后重试')
    }
    AppStorage.set('platformToken', payload.token)
    PlatformSessionService.notifyChanged()
  }

  // Token expiry is not a change of owner. Retain the verified public identity for reauthorization.
  static invalidateToken(): void {
    PlatformSessionService.setTokenBlocked(true)
    AppStorage.set('platformToken', '')
    SecureTokenStore.removePlatformToken()
  }

  static requireReauthorization(): void {
    PlatformSessionService.invalidateToken()
    PlatformSessionService.setReauthorizationRequired(true)
    PlatformSessionService.notifyChanged()
  }

  static clear(): void {
    PlatformSessionService.setTokenBlocked(true)
    AppStorage.set('platformToken', '')
    AppStorage.set('platformRole', 'MEMBER')
    AppStorage.set('platformNickName', '')
    AppStorage.set('platformAvatarUrl', '')
    AppStorage.set('platformHuaweiUserId', '')
    AppStorage.set('platformReauthRequired', false)
    PlatformSessionService.notifyChanged()
    SecureTokenStore.removePlatformToken()
    if (PlatformSessionService.platformPreferences === null) {
      return
    }
    try {
      PlatformSessionService.platformPreferences.clearSync()
      PlatformSessionService.platformPreferences.putSync('pendingTokenMutation', true)
      PlatformSessionService.platformPreferences.flushSync()
    } catch (err) {
      throw new Error('退出华为账号状态保存失败，请重试')
    }
  }

  static getToken(): string {
    if (PlatformSessionService.tokenBlocked) { return '' }
    const value: string | undefined = AppStorage.get('platformToken') as string | undefined
    return value === undefined ? '' : value
  }

  static getRole(): string {
    const value: string | undefined = AppStorage.get('platformRole') as string | undefined
    return value === undefined ? 'MEMBER' : value
  }

  static getNickName(): string {
    const value: string | undefined = AppStorage.get('platformNickName') as string | undefined
    return value === undefined ? '' : value
  }

  static getAvatarUrl(): string {
    const value: string | undefined = AppStorage.get('platformAvatarUrl') as string | undefined
    return value === undefined ? '' : value
  }

  static getHuaweiUserId(): string {
    const value: string | undefined = AppStorage.get('platformHuaweiUserId') as string | undefined
    return value === undefined ? '' : value
  }

  static updateRole(role: string): void {
    if (role !== 'MEMBER' && role !== 'SUPER_ADMIN') {
      return
    }
    AppStorage.set('platformRole', role)
    if (PlatformSessionService.platformPreferences !== null) {
      try {
        PlatformSessionService.platformPreferences.putSync('role', role)
        PlatformSessionService.platformPreferences.flushSync()
      } catch (err) {
        console.error('save platform role failed')
      }
    }
    PlatformSessionService.notifyChanged()
  }

  private static applyUser(user: PlatformUser): void {
    if (PlatformSessionService.platformPreferences === null) {
      throw new Error('Platform session storage unavailable')
    }
    try {
      PlatformSessionService.platformPreferences.putSync('role', user.platformRole)
      PlatformSessionService.platformPreferences.putSync('nickName', user.nickName)
      PlatformSessionService.platformPreferences.putSync('avatarUrl', user.avatarUrl)
      PlatformSessionService.platformPreferences.putSync('huaweiUserId', user.huaweiUserId)
      PlatformSessionService.platformPreferences.flushSync()
    } catch (err) {
      throw new Error('Platform profile persistence failed')
    }
    AppStorage.set('platformRole', user.platformRole)
    AppStorage.set('platformNickName', user.nickName)
    AppStorage.set('platformAvatarUrl', user.avatarUrl)
    AppStorage.set('platformHuaweiUserId', user.huaweiUserId)
  }

  private static setTokenBlocked(blocked: boolean): void {
    if (PlatformSessionService.platformPreferences === null) { throw new Error('Platform session storage unavailable') }
    if (blocked) { PlatformSessionService.tokenBlocked = true }
    PlatformSessionService.platformPreferences.putSync('pendingTokenMutation', blocked)
    PlatformSessionService.platformPreferences.flushSync()
    PlatformSessionService.tokenBlocked = blocked
  }

  private static setReauthorizationRequired(required: boolean): void {
    AppStorage.setOrCreate('platformReauthRequired', required)
    if (PlatformSessionService.platformPreferences === null) {
      return
    }
    try {
      PlatformSessionService.platformPreferences.putSync('reauthRequired', required)
      PlatformSessionService.platformPreferences.flushSync()
    } catch (err) {
      throw new Error('Platform reauthorization state persistence failed')
    }
  }

  private static notifyChanged(): void {
    const revision: number | undefined = AppStorage.get('platformRevision') as number | undefined
    AppStorage.set('platformRevision', revision === undefined ? 1 : revision + 1)
  }
}
