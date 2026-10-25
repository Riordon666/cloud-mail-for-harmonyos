import { DateTimeUtils } from './DateTimeUtils'

// Deliberately memory-only: never persist, upload, or collect request/response bodies.
export enum DiagnosticStage {
  API = 'API',
  HUAWEI_LOGIN = 'HUAWEI_LOGIN',
  HUAWEI_PROFILE = 'HUAWEI_PROFILE',
  AUTH = 'AUTH',
  PUSH = 'PUSH',
  PUSH_PREVIEW = 'PUSH_PREVIEW',
  NOTIFICATION_SETTINGS = 'NOTIFICATION_SETTINGS',
  DIAGNOSTICS = 'DIAGNOSTICS'
}

interface DiagnosticError {
  code?: number
  message?: string
}

export enum DiagnosticRetryOutcome {
  NONE = '',
  PENDING = 'retrying',
  RECOVERED = 'recovered after retry',
  FAILED = 'retry failed',
  CANCELLED = 'retry cancelled after session change'
}

export class DiagnosticEntry {
  id: string = ''
  time: string = ''
  stage: DiagnosticStage = DiagnosticStage.API
  code: string = ''
  detail: string = ''
  request: string = ''
  httpStatus: number = 0
  nativeCode: number = 0
  elapsedMs: number = -1
  attempt: number = 0
  retryOutcome: DiagnosticRetryOutcome = DiagnosticRetryOutcome.NONE
}

export class DiagnosticStore {
  private static entries: DiagnosticEntry[] = []
  private static sequence: number = 0
  private static readonly LIMIT: number = 50

  static code(stage: DiagnosticStage, code: number): string {
    return 'CM-' + stage + '-' + (Number.isFinite(code) && code !== 0 ? code.toString() : 'UNKNOWN')
  }

  static errorCode(error: Object): number {
    if (error === null || error === undefined) { return 0 }
    const code: number | undefined = (error as DiagnosticError).code
    return typeof code === 'number' && Number.isFinite(code) ? code : 0
  }

  static record(stage: DiagnosticStage, code: number, detail: string = ''): string {
    const entry: DiagnosticEntry = new DiagnosticEntry()
    entry.id = 'D' + Date.now().toString(36) + '-' + (++DiagnosticStore.sequence).toString(36)
    entry.time = new Date().toISOString()
    entry.stage = stage
    entry.code = DiagnosticStore.code(stage, code)
    entry.detail = DiagnosticStore.sanitizeNativeMessage(detail)
    DiagnosticStore.entries.unshift(entry)
    if (DiagnosticStore.entries.length > DiagnosticStore.LIMIT) { DiagnosticStore.entries.pop() }
    return entry.id
  }

  // Use only for SDK errors. Server messages and arbitrary Error.message are NOT collected.
  static nativeError(stage: DiagnosticStage, error: Object): string {
    const code: number = DiagnosticStore.errorCode(error)
    const message: string | undefined = error === null || error === undefined ? '' :
      (error as DiagnosticError).message
    DiagnosticStore.record(stage, code, typeof message === 'string' ? message : '')
    return DiagnosticStore.code(stage, code)
  }

  static error(stage: DiagnosticStage, error: Object): string {
    const code: number = DiagnosticStore.errorCode(error)
    DiagnosticStore.record(stage, code)
    return DiagnosticStore.code(stage, code)
  }

  static request(id: string, channel: string, method: string, path: string, status: number,
    nativeCode: number = 0, elapsedMs: number = -1, attempt: number = 1): void {
    const entry: DiagnosticEntry | undefined = DiagnosticStore.entries.find((item: DiagnosticEntry): boolean => item.id === id)
    if (entry === undefined) { return }
    entry.request = (channel === 'mail' ? 'mail' : 'external') + ' ' +
      (['GET', 'POST', 'PUT', 'DELETE'].includes(method) ? method : 'REQUEST') + ' ' + DiagnosticStore.route(path)
    entry.httpStatus = Number.isFinite(status) ? status : 0
    entry.nativeCode = Number.isFinite(nativeCode) ? nativeCode : 0
    entry.elapsedMs = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Math.round(elapsedMs) : -1
    entry.attempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0
  }

  // Link only the original failure to its own retry; keep the failure as evidence.
  static retryResult(id: string, outcome: DiagnosticRetryOutcome): void {
    const entry: DiagnosticEntry | undefined = DiagnosticStore.entries.find((item: DiagnosticEntry): boolean => item.id === id)
    if (entry !== undefined) { entry.retryOutcome = outcome }
  }

  // Only static route words are retained; host, query, fragments and dynamic IDs are excluded.
  static route(path: string): string {
    const words: string[] = ['api', 'v1', 'platform', 'auth', 'huawei', 'login', 'logout', 'register',
      'anchor', 'instances', 'bindings', 'verify', 'import', 'me', 'my', 'loginUserInfo', 'list', 'detail',
      'email', 'account', 'send', 'delete', 'update', 'read', 'unread', 'star', 'unstar', 'config', 'settings',
      'public', 'registration', 'capabilities', 'push', 'devices', 'revoke', 'preview', 'profile', 'password',
      'stats', 'page', 'users', 'roles', 'admin', 'native', 'info', 'refresh', 'registration-code']
    const route: string = path.replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0]
    return route.split('/').filter((part: string): boolean => part !== '').slice(0, 8)
      .map((part: string): string => words.includes(part) ? part : ':redacted').join('/')
  }

  static sanitizeNativeMessage(message: string): string {
    // Redact before truncation so a long value cannot leave a partial credential behind.
    let value: string = message.slice(0, 8192)
    value = value.replace(/-----BEGIN[\s\S]*/gi, '[redacted]')
    value = value.replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[credential]')
    value = value.replace(/(?:authorization(?:[_-]?code)?|auth[_-]?code|service[_-]?auth[_-]?code|access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|cookie|union[_-]?id|open[_-]?id|email|phone|account|user[_-]?id|session[_-]?id|nonce|state|subject|body|content)["']?\s*[:=][\s\S]*/gi, '[sensitive details omitted]')
    value = value.replace(/https?:\/\/[^\s<>"']+/gi, '[url]')
    value = value.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    value = value.replace(/"[^"\r\n]*"|'[^'\r\n]*'/g, '[quoted value]')
    value = value.replace(/\b[A-Za-z0-9_+\/.=%-]{24,}\b/g, '[identifier]')
    value = value.replace(/\b\d{7,}\b/g, '[number]')
    value = value.replace(/[\u0000-\u001f\u007f]/g, ' ')
    return value.slice(0, 512)
  }

  // Isolated snapshot: refreshing the UI or recording later errors cannot change a shared report.
  static snapshot(): DiagnosticEntry[] {
    return DiagnosticStore.entries.map((entry: DiagnosticEntry): DiagnosticEntry => {
      const copy: DiagnosticEntry = new DiagnosticEntry()
      copy.id = entry.id
      copy.time = entry.time
      copy.stage = entry.stage
      copy.code = entry.code
      copy.detail = entry.detail
      copy.request = entry.request
      copy.httpStatus = entry.httpStatus
      copy.nativeCode = entry.nativeCode
      copy.elapsedMs = entry.elapsedMs
      copy.attempt = entry.attempt
      copy.retryOutcome = entry.retryOutcome
      return copy
    })
  }

  static report(entries: DiagnosticEntry[] = DiagnosticStore.snapshot()): string {
    return entries.map((entry: DiagnosticEntry): string => {
      let text: string = DateTimeUtils.formatDiagnosticTime(entry.time) + '  ' + entry.id + '\n' + entry.code
      if (entry.request !== '') { text += '\nRequest: ' + entry.request }
      if (entry.httpStatus !== 0) { text += '\nHTTP: ' + entry.httpStatus.toString() }
      if (entry.nativeCode !== 0) { text += '\nSDK: ' + entry.nativeCode.toString() }
      if (entry.elapsedMs >= 0) { text += '\nElapsed: ' + entry.elapsedMs.toString() + ' ms' }
      if (entry.attempt > 0) { text += '\nAttempt: ' + entry.attempt.toString() }
      if (entry.retryOutcome !== DiagnosticRetryOutcome.NONE) { text += '\nOutcome: ' + entry.retryOutcome }
      if (entry.detail !== '') { text += '\nDetail: ' + entry.detail }
      return text
    }).join('\n\n')
  }

  static count(): number { return DiagnosticStore.entries.length }
  static clear(): void { DiagnosticStore.entries = [] }
}
