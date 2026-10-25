export class PushRegistration {
  deviceId: string = ''
  appProfileId: string = ''
  unregisterToken: string = ''
  expiresAt: number = 0
}

export class PushDeviceRequest {
  deviceId: string = ''
  pushToken: string = ''
  appProfileId: string = ''
  enabled: boolean = true
  showPreview: boolean = true
  instanceId: string = ''
  multiMailbox: boolean = true
  unregisterToken: string = ''
  cloudPollConsent: boolean | undefined = undefined
  mailboxToken: string | undefined = undefined
}

// Consent is tied to an owner and mailbox, not to the currently visible tab.
// These records are stored in AssetStore, never restored from preferences alone.
export class PushSubscription {
  owner: string = ''
  profileId: string = ''
  instanceId: string = ''
  mailboxOwner: string = ''
  showPreview: boolean = true
  cloudPollConsent: boolean = false
  lastSync: number = 0
  lastStatusCheck: number = 0
  status: string = 'syncing'
  cloud: PushCloudStatus = new PushCloudStatus()
}

export class PushCloudStatus {
  state: string = ''
  mode: string = ''
  lastSuccessAt: number = 0
  nextRetryAt: number = 0
  failures: number = 0
  pendingDeliveries: number = 0
  checkedAt: number = 0
}

export class PushRevokeRequest {
  deviceId: string = ''
  appProfileId: string = ''
  unregisterToken: string = ''
}

export class PushOpenTarget {
  openMode: string = 'detail'
  instanceId: string = ''
  ownerEmail: string = ''
  accountId: number = 0
  emailId: number = 0
  profileId: string = ''

  static matches(target: PushOpenTarget, profileId: string, instanceId: string, email: string): boolean {
    return profileId !== '' && target.profileId === profileId && target.instanceId === instanceId &&
      target.ownerEmail.toLowerCase() === email.toLowerCase() &&
      Number.isSafeInteger(target.accountId) &&
      ((target.openMode === 'detail' && target.accountId > 0) ||
        (target.openMode === 'inbox' && target.accountId >= 0)) &&
      Number.isSafeInteger(target.emailId) && target.emailId > 0
  }
}
