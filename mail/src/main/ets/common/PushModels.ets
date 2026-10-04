export class PushRegistration {
  deviceId: string = ''
  appProfileId: string = ''
  unregisterToken: string = ''
  expiresAt: string = ''
}

export class PushDeviceRequest {
  deviceId: string = ''
  pushToken: string = ''
  appProfileId: string = ''
  enabled: boolean = true
  showPreview: boolean = true
  instanceId: string = ''
  cloudPollConsent: boolean | undefined = undefined
  mailboxToken: string | undefined = undefined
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
