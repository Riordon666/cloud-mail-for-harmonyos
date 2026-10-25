import { preferences } from '@kit.ArkData'

import Constants from './Constants'
import { MailInstance, MailInstancePayload } from './InstanceModels'

export class InstanceRegistry {
  private static readonly DEFAULT_INSTANCE_ID: string = 'riordon-cloud-mail'
  private static registryPreferences: preferences.Preferences | null = null
  private static instances: MailInstance[] = []
  private static activeInstanceId: string = InstanceRegistry.DEFAULT_INSTANCE_ID

  static initialize(context: Context): void {
    try {
      InstanceRegistry.registryPreferences = preferences.getPreferencesSync(context, { name: 'cloud_mail_instances' })
      const storedInstances: string = InstanceRegistry.registryPreferences.getSync('instances', '') as string
      InstanceRegistry.activeInstanceId = InstanceRegistry.registryPreferences.getSync(
        'activeInstanceId', InstanceRegistry.DEFAULT_INSTANCE_ID) as string
      InstanceRegistry.instances = InstanceRegistry.parseInstances(storedInstances)
    } catch (err) {
      console.error('initialize instance registry failed')
      InstanceRegistry.instances = []
      InstanceRegistry.activeInstanceId = InstanceRegistry.DEFAULT_INSTANCE_ID
    }
    InstanceRegistry.ensureDefaultInstance()
    if (InstanceRegistry.find(InstanceRegistry.activeInstanceId) === null) {
      InstanceRegistry.activeInstanceId = InstanceRegistry.DEFAULT_INSTANCE_ID
    }
    InstanceRegistry.persist()
  }

  static getDefaultInstanceId(): string {
    return InstanceRegistry.DEFAULT_INSTANCE_ID
  }

  static getActiveInstanceId(): string {
    return InstanceRegistry.activeInstanceId
  }

  static getActiveInstance(): MailInstance {
    const instance: MailInstance | null = InstanceRegistry.find(InstanceRegistry.activeInstanceId)
    if (instance !== null) {
      return instance
    }
    return InstanceRegistry.createDefaultInstance()
  }

  static getInstances(): MailInstance[] {
    const result: MailInstance[] = []
    for (let index = 0; index < InstanceRegistry.instances.length; index++) {
      result.push(InstanceRegistry.instances[index])
    }
    return result
  }

  static find(instanceId: string): MailInstance | null {
    for (let index = 0; index < InstanceRegistry.instances.length; index++) {
      if (InstanceRegistry.instances[index].instanceId === instanceId) {
        return InstanceRegistry.instances[index]
      }
    }
    return null
  }

  static save(instance: MailInstance): void {
    const next: MailInstance[] = InstanceRegistry.instances.slice()
    let replaced: boolean = false
    for (let index = 0; index < next.length; index++) {
      if (next[index].instanceId === instance.instanceId) {
        next[index] = instance
        replaced = true
        break
      }
    }
    if (!replaced) {
      next.push(instance)
    }
    InstanceRegistry.commit(next, InstanceRegistry.activeInstanceId)
  }

  static updateSession(instanceId: string, email: string, role: string, roleName: string,
    accountId: number, instanceRole: string = ''): void {
    const previous: MailInstance | null = InstanceRegistry.find(instanceId)
    if (previous === null) {
      return
    }
    const instance: MailInstance = new MailInstance(previous.instanceId, previous.displayName,
      previous.apiBaseUrl, previous.originHost, previous.localEmail, previous.localRole,
      previous.localRoleName, previous.accountId, previous.instanceRole)
    instance.localEmail = email
    instance.localRole = role
    instance.localRoleName = roleName
    instance.accountId = accountId
    if (instanceRole !== '') {
      instance.instanceRole = instanceRole
    }
    InstanceRegistry.save(instance)
  }

  static updateMetadata(instanceId: string, displayName: string, apiBaseUrl: string = '',
    originHost: string = ''): boolean {
    const previous: MailInstance | null = InstanceRegistry.find(instanceId)
    if (previous === null) {
      return false
    }
    const instance: MailInstance = new MailInstance(previous.instanceId, previous.displayName,
      previous.apiBaseUrl, previous.originHost, previous.localEmail, previous.localRole,
      previous.localRoleName, previous.accountId, previous.instanceRole)
    let changed: boolean = false
    if (displayName !== '' && instance.displayName !== displayName) {
      instance.displayName = displayName
      changed = true
    }
    if (apiBaseUrl !== '' && instance.apiBaseUrl !== apiBaseUrl) {
      instance.apiBaseUrl = apiBaseUrl
      changed = true
    }
    if (originHost !== '' && instance.originHost !== originHost) {
      instance.originHost = originHost
      changed = true
    }
    if (changed) {
      InstanceRegistry.save(instance)
    }
    return changed
  }

  static setActiveInstance(instanceId: string): boolean {
    if (InstanceRegistry.find(instanceId) === null) {
      return false
    }
    InstanceRegistry.commit(InstanceRegistry.instances, instanceId)
    return true
  }

  static remove(instanceId: string): boolean {
    if (instanceId === InstanceRegistry.DEFAULT_INSTANCE_ID) {
      return false
    }
    const next: MailInstance[] = []
    let removed: boolean = false
    for (let index = 0; index < InstanceRegistry.instances.length; index++) {
      if (InstanceRegistry.instances[index].instanceId === instanceId) {
        removed = true
      } else {
        next.push(InstanceRegistry.instances[index])
      }
    }
    if (!removed) {
      return false
    }
    const nextActiveId: string = InstanceRegistry.activeInstanceId === instanceId ?
      InstanceRegistry.DEFAULT_INSTANCE_ID : InstanceRegistry.activeInstanceId
    InstanceRegistry.commit(next, nextActiveId)
    return true
  }

  private static ensureDefaultInstance(): void {
    if (InstanceRegistry.find(InstanceRegistry.DEFAULT_INSTANCE_ID) !== null) {
      return
    }
    InstanceRegistry.instances.unshift(InstanceRegistry.createDefaultInstance())
  }

  private static createDefaultInstance(): MailInstance {
    return new MailInstance(
      InstanceRegistry.DEFAULT_INSTANCE_ID,
      '云笺集主服务',
      Constants.API_URL,
      'mail.riordon.xyz'
    )
  }

  private static parseInstances(value: string): MailInstance[] {
    if (value === '') {
      return []
    }
    try {
      const payloads: MailInstancePayload[] = JSON.parse(value) as MailInstancePayload[]
      const result: MailInstance[] = []
      for (let index = 0; index < payloads.length; index++) {
        const instance: MailInstance = MailInstance.fromPayload(payloads[index])
        if (instance.instanceId !== '' && instance.apiBaseUrl !== '') {
          result.push(instance)
        }
      }
      return result
    } catch (err) {
      console.error('parse instance registry failed')
      return []
    }
  }

  private static persist(): void {
    InstanceRegistry.persistValues(InstanceRegistry.instances, InstanceRegistry.activeInstanceId)
  }

  // Publish a routing change only after persistence succeeds. A failed write must never
  // pair a new instance URL with the previous mailbox's still-active token.
  private static commit(instances: MailInstance[], activeInstanceId: string): void {
    if (InstanceRegistry.registryPreferences === null) {
      throw new Error('保存邮箱服务信息失败，请检查设备存储后重试')
    }
    try {
      InstanceRegistry.persistValues(instances, activeInstanceId)
    } catch (err) {
      // putSync mutates the Preferences cache even when flushSync fails. Restore that
      // cache too, so a later unrelated flush cannot accidentally commit this candidate.
      try { InstanceRegistry.persist() } catch (restoreError) {
        console.error('restore instance registry preferences failed')
      }
      throw (err as Error)
    }
    InstanceRegistry.instances = instances
    InstanceRegistry.activeInstanceId = activeInstanceId
  }

  private static persistValues(instances: MailInstance[], activeInstanceId: string): void {
    if (InstanceRegistry.registryPreferences === null) {
      return
    }
    try {
      InstanceRegistry.registryPreferences.putSync('instances', JSON.stringify(instances))
      InstanceRegistry.registryPreferences.putSync('activeInstanceId', activeInstanceId)
      InstanceRegistry.registryPreferences.flushSync()
    } catch (err) {
      throw new Error('保存邮箱服务信息失败，请检查设备存储后重试')
    }
  }
}
