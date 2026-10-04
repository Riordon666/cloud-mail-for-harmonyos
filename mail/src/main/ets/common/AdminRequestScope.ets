import { RequestScope } from './RequestScope'
import { SessionService } from './SessionService'

export class AdminRequestScope {
  static capture(): RequestScope {
    const email: string | undefined = AppStorage.get('authEmail') as string | undefined
    const revision: number | undefined = AppStorage.get('sessionRevision') as number | undefined
    return new RequestScope(SessionService.getActiveInstanceId(), SessionService.getApiBaseUrl(),
      SessionService.getToken(), email === undefined ? '' : email, revision === undefined ? 0 : revision)
  }

  static isCurrent(scope: RequestScope): boolean {
    return RequestScope.matches(scope, AdminRequestScope.capture())
  }

  static ensureCurrent(scope: RequestScope): void {
    if (!AdminRequestScope.isCurrent(scope)) {
      throw new Error('Admin request session changed')
    }
  }
}

export class AdminRequestTicket {
  readonly sequence: number
  readonly scope: RequestScope

  constructor(sequence: number, scope: RequestScope) {
    this.sequence = sequence
    this.scope = scope
  }
}

// A new filter, page, disappearance or session revision invalidates older results.
export class AdminRequestGate {
  private sequence: number = 0

  start(): AdminRequestTicket {
    this.sequence += 1
    return new AdminRequestTicket(this.sequence, AdminRequestScope.capture())
  }

  cancel(): void {
    this.sequence += 1
  }

  isCurrent(ticket: AdminRequestTicket): boolean {
    return ticket.sequence === this.sequence && AdminRequestScope.isCurrent(ticket.scope)
  }
}
